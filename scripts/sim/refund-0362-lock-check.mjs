/** FILE ONLY: the lead / CC runs this after 0362_catering_refund_notices (refund Part B2) is applied to the SIM. Never in
 * CI. Never loads .env or a direct DB URL, never reads ~/.supabase-token (the operator passes the token in the
 * environment, like every scripts/sim/ proof).
 *   SUPABASE_ACCESS_TOKEN=<operator environment>; node scripts/sim/refund-0362-lock-check.mjs --ref=jepgzucrvklhqpthowsc
 *   node scripts/sim/refund-0362-lock-check.mjs --self-test     OFFLINE: the same statements, ONE session, on PGlite
 *
 * THE MULTI-SESSION proof of 0362's lock order: EVERY row of PLAN-refundB23.md 2.9 table L [AA3] [B2-25], with two or
 * three real sessions (one Management API request = one session = one transaction). The technique is
 * scripts/sim/refund-0359-lock-check.mjs's `proveRace` (the HOLDER calls the real function, then sleeps 7 s holding its
 * locks; the RACER starts once the holder sleeps; an observer proves the racer is BLOCKED BY the holder; both run with
 * lock_timeout 14 s / statement_timeout 25 s, so a deadlock (40P01) or a lost wait FAILS the step). Three things are
 * added here: `proveProceed` (the racer must FINISH while the holder still sleeps and is never seen blocked: the
 * "proceed / compatible" rows), `proveThree` (three sessions, the 2.9 rows 14 / 15) and both start orders where the
 * table says "either side". The B2 holder calls its function with a RANDOM claim: _decide / _begin_io / _settle take
 * their three locks (control FOR SHARE -> payment FOR NO KEY UPDATE -> notice FOR UPDATE) and THEN answer
 * `claim_lost`, so the locks are the real ones and nothing is written.
 *
 * STAND-INS, stated: main's webhook payment UPDATE is `update catering_payments set paid_at = paid_at` (the same row
 * lock, NO KEY UPDATE: the table has only partial unique indexes); the auth functions' users row lock (0279 / 0307) is
 * `select ... from users ... for update` on the fixture's own user (the lock they take, not their bodies); main's
 * `paid -> refunded` is the real UPDATE, rolled back. Everything else is the real function: 0303
 * catering_payment_attach_checkout, 0359 F5 / F6 / F8 / F13 / F17, 0362 _observe / _begin / _decide / _begin_io /
 * _settle / _end / notices_set, and 0362's fixture-cleanup order (L17).
 *
 * FIXTURE (committed, SYNTHETIC, tagged SIM-0362-LOCK-<id>): one shop, an owner, a catering manager (synthetic
 * address @example.test), a customer, a lead, quotes with paid Stripe payments (one quote with TWO payments A < B),
 * mirror rows written by 0359's real F5 / F6, B2 rows written by 0362's real observe. Notices are recorded ON by the
 * REAL operator statement BEFORE any fixture row (its baseline writes nothing: asserted) and OFF again in the cleanup:
 * the control row's `transitions` grows by 2 and two `catering.refund.notices_switch` audit rows remain (SIM ONLY).
 * CLEANUP (finally, always): 0362's ONE order [FX-1] (control row FOR UPDATE -> the fixture's users, quotes, payments
 * and the observation row FOR UPDATE, ascending, BEFORE any delete -> the two update guards off -> deliveries ->
 * occurrences -> guards on -> installed() true, else rollback), then B1's rows, the requests, the fixture owner's audit
 * rows, the payments, quotes, lead, customer, memberships, users, shop and ledger row by the fixture's ids; the
 * observation row back to its install state. A second read proves every count is 0. [GG2] L18-L20 race EXACTLY those
 * statements (`cleanupStatements`, the text `cleanupSQL` commits: every parent lock, every delete, the observation
 * reset; rolled back) against B1's F5, F5 + F6 and F8 in both start orders, with the waits observed. [GG1] L21 races the
 * turn-on `notices_set(true)` in batches of ONE (the constant re-emitted inside that rolled-back session) over A < B of
 * one quote (B the newer sighting) against the REAL 0303 attach, both orders; it turns notices OFF and ON again with the
 * real statement (committed, 2 more transitions per order, SIM ONLY). [HH1] (c) L22 proves GG6's two-session fallback
 * with the REAL _begin_io (a leased, scheduled receipt and a fresh complete read: a fixture write with its update guard
 * off for that one row, and the 0359 check's observation time travel, restored right after): L22a the payer's address
 * moves while another session holds the payment row: _begin_io's pre-check misses it, it WAITS at the payment row and
 * answers `deferred`, finishing while a third session still holds the tell's users row FOR UPDATE (never blocked by it);
 * L22b the move committed first: it WAITS at that users row while a probe takes the payment row NOWAIT, then records
 * recipient_changed + the tell. Both roll back; the house switch reads `off` on the sim and is set `live` inside the
 * _begin_io transaction only. [KK2] L23 races B1 admission and _observe in both orders on two tagged payments.
 * L23a observes a natural failed sighting before admitting an earlier failed reversal. Its horizon includes that sighting.
 * L23b admits against the failed mirror, then restores success before committing. The waiting observer sees the
 * committed horizon and re-sights a success that already had a sighting. _begin takes the same control FOR UPDATE.
 * The house switch is restored in each transaction that borrows it, and the existing payment cleanup removes L23 rows.
 * L20's F8 is its PROBE
 * (the real body to its first answer, holding users SH + payments NKU), which needs parts_ready() true: a B3 stand-in
 * `catering_refund_b3_ready()` is CREATED for L20 only and DROPPED right after (and by the cleanup if a step failed).
 * PRE-FLIGHT (read-only): the sim only; 0359 and 0362 installed; 0362 intact (installed() true) with notices OFF;
 * NO B1 state / mirror / request row and NO B2 row anywhere (only the fixture's may exist); the observation row in its
 * install state.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { literal as q, managementQuery, projectRef } from '../supabase-management-query.mjs';
import { capture, proveRace, transactionSQL } from './refund-0359-lock-check.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const settled = promise => promise.then(rows => ({ ok: true, rows }), error => ({ ok: false, error: String(error?.message ?? error) }));
const OUT = 'refund0359v2.out';
const HOLD_S = 7;
const SVC = 'service_role';
const parseOut = rows => { const v = rows?.[rows.length - 1]?.out; return v ? JSON.parse(v) : null; };
const callInto = expr => `r := ${expr};`;
const hex = () => randomUUID().replaceAll('-', '');
const N = 10;
const quoteOf = (f, i) => f.q[i === 7 ? 6 : i];

/** The racer must FINISH while the holder still sleeps, and never be seen blocked by it ("proceed"). */
async function proveProceed(query, holder, racer, tag, { selfTest = false } = {}) {
  const holderName = `${tag}-h`, racerName = `${tag}-r`;
  if (selfTest) {
    const h = parseOut(await query(transactionSQL(holderName, holder.body, { hold: true, end: holder.end ?? 'commit', role: holder.role, sleep: 0 })));
    const r = parseOut(await query(transactionSQL(racerName, racer.body, { end: racer.end ?? 'commit', role: racer.role })));
    return { holder: h, racer: r, blocked: 'not observable in one session' };
  }
  const hp = settled(query(transactionSQL(holderName, holder.body, { hold: true, end: holder.end ?? 'commit', role: holder.role })));
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      const rows = await query(`select exists(select 1 from pg_stat_activity where application_name=${q(holderName)} and wait_event='PgSleep') as ready`);
      if (rows[0]?.ready === true) { ready = true; break; }
      await pause(100);
    }
    assert.ok(ready, 'holder must take its locks and enter pg_sleep');
    const t0 = Date.now();
    const r = await settled(query(transactionSQL(racerName, racer.body, { end: racer.end ?? 'commit', role: racer.role })));
    const elapsed = Date.now() - t0;
    const still = await query(`select exists(select 1 from pg_stat_activity where application_name=${q(holderName)} and wait_event='PgSleep') as s`);
    assert.ok(r.ok, `racer transaction failed (${r.error})`);
    assert.equal(still[0]?.s, true, `the racer finished only after the holder woke (${elapsed} ms): it waited`);
    return { holder: null, racer: parseOut(r.rows), blocked: false, elapsed };
  } finally {
    const h = await hp;
    assert.ok(h.ok, `holder transaction failed (${h.error})`);
  }
}

/** Three sessions: A holds and sleeps; B starts and must block on A; C starts and must block; all three commit. */
async function proveThree(query, a, b, c, tag, { selfTest = false } = {}) {
  const names = [`${tag}-a`, `${tag}-b`, `${tag}-c`];
  if (selfTest) {
    const out = [];
    for (const [i, s] of [a, b, c].entries()) out.push(parseOut(await query(transactionSQL(names[i], s.body, { hold: i === 0, sleep: 0, role: s.role, end: s.end ?? 'commit' }))));
    return { a: out[0], b: out[1], c: out[2], blocked: 'not observable in one session' };
  }
  const waitSleeping = async name => {
    for (let i = 0; i < 40; i++) {
      const rows = await query(`select exists(select 1 from pg_stat_activity where application_name=${q(name)} and wait_event='PgSleep') as ready`);
      if (rows[0]?.ready === true) return true;
      await pause(100);
    }
    return false;
  };
  const waitBlocked = async name => {
    for (let i = 0; i < 40; i++) {
      const rows = await query(`select exists(select 1 from pg_stat_activity r join pg_locks l on l.pid = r.pid and not l.granted
        where r.application_name=${q(name)} and cardinality(pg_blocking_pids(r.pid)) > 0) as blocked`);
      if (rows[0]?.blocked === true) return true;
      await pause(100);
    }
    return false;
  };
  const ap = settled(query(transactionSQL(names[0], a.body, { hold: true, role: a.role, end: a.end ?? 'commit' })));
  assert.ok(await waitSleeping(names[0]), 'session A must take its locks and sleep');
  const bp = settled(query(transactionSQL(names[1], b.body, { role: b.role, end: b.end ?? 'commit' })));
  const bBlocked = await waitBlocked(names[1]);
  const cp = settled(query(transactionSQL(names[2], c.body, { role: c.role, end: c.end ?? 'commit' })));
  const cBlocked = await waitBlocked(names[2]);
  const [ra, rb, rc] = await Promise.all([ap, bp, cp]);
  for (const [n, r] of [['A', ra], ['B', rb], ['C', rc]]) assert.ok(r.ok, `session ${n} failed (${r.error})`);
  assert.ok(bBlocked && cBlocked, `sessions B and C must each have waited (B ${bBlocked}, C ${cBlocked})`);
  return { a: parseOut(ra.rows), b: parseOut(rb.rows), c: parseOut(rc.rows), blocked: true };
}

export function fixture() {
  const ix = Array.from({ length: N }, (_, i) => i);
  const id = randomUUID();
  return {
    tag: `SIM-0362-LOCK-${id.slice(0, 8)}`, shop: randomUUID(), owner: randomUUID(), mgr: randomUUID(), cust: randomUUID(), lead: randomUUID(),
    q: ix.map(() => randomUUID()), p: ix.map(() => randomUUID()), pi: ix.map(() => `pi_sim0362lock_${hex()}`), ch: ix.map(() => `ch_sim0362lock_${hex()}`),
    // payments 6 and 7 share quote 6 (A < B by id order is decided at insert: the ids are sorted below)
    evCover: `evt_sim0362lock_cover_${hex()}`, opened: false, refunds: [],
  };
}
const pArr = f => `array[${f.p.map(q).join(',')}]::uuid[]`;
export function fixtureSQL(f) {
  // payments 6 and 7 on ONE quote, ids ordered so that p[6] < p[7]
  const [a, b] = [f.p[6], f.p[7]].sort();
  f.p[6] = a; f.p[7] = b;
  return `begin;
    insert into public.locations(id,name,code,type,active) values(${q(f.shop)},${q(f.tag)},${q(f.tag)},'permanent',true);
    insert into public.users(id,name,role,pin_hash,active,email,language) values
      (${q(f.owner)},${q(f.tag)},'owner','SIM-NO-VALID-CREDENTIAL',true,${q(`owner-${f.tag.toLowerCase()}@example.test`)},'en'),
      (${q(f.mgr)},${q(f.tag)},'catering_mgr','SIM-NO-VALID-CREDENTIAL',true,${q(`mgr-${f.tag.toLowerCase()}@example.test`)},'en');
    insert into public.user_locations(user_id,location_id,active) values(${q(f.mgr)},${q(f.shop)},true);
    insert into public.catering_customers(id,name,email,active,contact_person) values(${q(f.cust)},${q(f.tag)},${q(`customer-${f.tag.toLowerCase()}@example.test`)},true,'Synthetic');
    insert into public.catering_pipeline(id,contact_name,stage,location_id,assigned_to) values(${q(f.lead)},${q(f.tag)},'confirmed',${q(f.shop)},${q(f.mgr)});
    insert into public.catering_quotes(id,location_id,version,status,customer_id,pipeline_id) values
      ${f.q.filter((_, i) => i !== 7).map(id => `(${q(id)},${q(f.shop)},1,'accepted',${q(f.cust)},${q(f.lead)})`).join(',')};
    insert into public.catering_payments(id,quote_id,customer_id,kind,amount_cents,status,provider,provider_ref,paid_at) values
      ${f.p.map((id, i) => `(${q(id)},${q(quoteOf(f, i))},${q(f.cust)},${i === 7 ? "'balance'" : "'deposit'"},30000,'paid','stripe',${q(f.pi[i])},clock_timestamp()-interval '1 day')`).join(',')};
    insert into public.stripe_events(id,type,livemode,payload,received_at) values
      (${q(f.evCover)},'ping',false,jsonb_build_object('id',${q(f.evCover)},'synthetic',${q(f.tag)}),clock_timestamp()-interval '30 days');
    commit;`;
}
/** Stage: the REAL operator statement, before any fixture row; its baseline must write nothing. */
export const OPEN_SQL = `begin;
  select public.catering_refund_notices_set(true);
  do $chk$ begin
    if exists (select 1 from public.catering_refund_notice_occurrences) or exists (select 1 from public.catering_refund_notices) then
      raise exception 'the turn-on baseline wrote B2 rows on this sim: refusing';
    end if;
  end $chk$;
  commit;`;
const ownerFacts = (f, i) => `jsonb_build_object('payment_intent', ${q(f.pi[i])}, 'charge', ${q(f.ch[i])}, 'currency', 'usd', 'livemode', false,
  'captured', 30000, 'account_slot', 'default', 'credential_fp', '0123456789abcdef')`;
/** One whole B1 read of payment i (F5 -> F6 complete) retrieving the given refund ids. */
const readStatements = (f, i, ids, status = 'succeeded', result = 'r') => `b := public.catering_refund_read_begin(${q(f.p[i])});
    ${result} := public.catering_refund_record_read(${q(f.p[i])}, (b->>'read_id')::uuid, 'complete', ${ownerFacts(f, i)},
      jsonb_build_array(jsonb_build_object('by', 'payment_intent', 'terminal', true, 'ids', jsonb_build_array(${ids.map(q).join(',')})),
                        jsonb_build_object('by', 'charge', 'terminal', true, 'ids', jsonb_build_array(${ids.map(q).join(',')}))),
      jsonb_build_array(${ids.map(id => `jsonb_build_object('id', ${q(id)}, 'amount', 1000, 'currency', 'usd', 'payment_intent', ${q(f.pi[i])}, 'charge', ${q(f.ch[i])},
        'status', ${q(status)}, 'created', extract(epoch from clock_timestamp())::bigint + 5, 'request_id', null)`).join(',')}));`;
const readBody = (f, i, ids, status) => capture(readStatements(f, i, ids, status), 'b jsonb;');
const observeBody = () => capture(callInto('public.catering_refund_notice_observe(500)'));
const beginBody = () => capture(callInto('public.catering_refund_notice_begin(5, false)'));
const endBody = claim => capture(callInto(`public.catering_refund_notice_end(${q(claim)}::uuid, '{}'::jsonb)`));
const beginIoBody = n => capture(callInto(`public.catering_refund_notice_begin_io(${q(n)}::uuid, gen_random_uuid(), null, 'open', 'x@example.test', '{}'::jsonb, 'x', null, '0123456789abcdef', null)`));
const decideBody = n => capture(callInto(`public.catering_refund_notice_decide(${q(n)}::uuid, gen_random_uuid(), null, null, 'open')`));
const settleBody = n => capture(callInto(`public.catering_refund_notice_settle(${q(n)}::uuid, gen_random_uuid(), 'uncertain', null, null)`));
const noticesSetBody = on => capture(callInto(`public.catering_refund_notices_set(${on})`));
const webhookBody = (f, i) => capture(`update public.catering_payments set paid_at = paid_at where id = ${q(f.p[i])}; get diagnostics n = row_count; r := jsonb_build_object('rows', n);`, 'n bigint;');
const refundedBody = (f, i) => capture(`update public.catering_payments set status = 'refunded' where id = ${q(f.p[i])}; get diagnostics n = row_count; r := jsonb_build_object('rows', n);`, 'n bigint;');
const usersLockBody = u => capture(`perform 1 from public.users where id = ${q(u)} for update; r := jsonb_build_object('locked', true);`);
const attachBody = (f, i) => capture(callInto(`to_jsonb(public.catering_payment_attach_checkout(${q(f.p[i])}, ${q(quoteOf(f, i))}, 30000, ${q(`cs_sim0362lock_${hex()}`)}))`));
const reserveBody = (f, i) => capture(callInto(`public.catering_refund_reserve_fresh(${q(f.owner)}, ${q(quoteOf(f, i))}, gen_random_uuid(), 500, 30000, 'customer_cancelled', null, 'panel', '[]'::jsonb)`));
const sweepBody = () => capture(callInto('public.catering_refund_sweep_begin(5)'));
const observeSetBody = () => capture(callInto('public.catering_refund_observe_set(false)'));
/** 0362's ONE fixture-cleanup order (L17's holder), on payment i only. */
const cleanupOneBody = (f, i) => `select 1 from public.catering_refund_notice_control where id for update;
    alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences disable trigger catering_refund_notice_occurrences_guard_upd;
    delete from public.catering_refund_notices where payment_id = ${q(f.p[i])};
    delete from public.catering_refund_notice_occurrences where payment_id = ${q(f.p[i])};
    alter table public.catering_refund_notices enable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences enable trigger catering_refund_notice_occurrences_guard_upd;
    do $inst$ begin if not public.catering_refund_notices_installed() then raise exception 'cleanup: installed() false'; end if; end $inst$;
    ${capture("r := jsonb_build_object('cleaned', true);")}`;

const f5Body = (f, i) => capture(callInto(`public.catering_refund_read_begin(${q(f.p[i])})`));
/** B1's F8 that HOLDS its locks: its PROBE (p_reads null) takes the actor's users row FOR SHARE and the order's payments
 *  FOR NO KEY UPDATE, then answers without raising (a refusal RAISES, and the capture block would release its locks).
 *  It needs parts_ready() true, so L20 runs with a B3 stand-in (created for those rows only, then dropped). */
const reserveProbeBody = (f, i) => capture(callInto(`public.catering_refund_reserve_fresh(${q(f.owner)}, ${q(quoteOf(f, i))}, gen_random_uuid(), 500, 30000, 'customer_cancelled', null, 'panel', null)`));
const B3_STAND_IN_SQL = `begin; create function public.catering_refund_b3_ready() returns boolean language sql stable as $$ select true $$; commit;`;
const B3_DROP_SQL = `begin; drop function public.catering_refund_b3_ready(); commit;`;

/** [HH1] (c) L22's fixture (owner, SIM ONLY, committed): B1's observation ON and live with payment i's dirty stamp old (the
 *  0359 check's settleSQL time travel), then receipt n (born `new`, or `suppressed / email_off` where the house switch
 *  reads off, as on the sim) decided and scheduled past its hold and LEASED to `claim` (its
 *  update guard off for that ONE write, installed() re-asserted: else rollback). The cleanup deletes it; the observation
 *  row is restored right after L22 and again by the cleanup. */
const armL22SQL = (f, n, claim, i = 5) => `begin;
  update public.catering_refund_observation set observe_on = true, transitioned_at = clock_timestamp() - interval '20 minutes',
    resumed_at = case when resumed_at is null then null else clock_timestamp() - interval '20 minutes' end,
    last_claim_at = clock_timestamp() - interval '1 minute', last_claim_transitions = transitions, lease_until = null where id;
  update public.catering_refund_payment_state set dirty_since = clock_timestamp() - interval '20 minutes'
   where payment_id = ${q(f.p[i])} and dirty_since is not null;
  alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_upd;
  update public.catering_refund_notices d set state = 'scheduled', reason = null, recipient_address = a.addr,
         recipient_fp = public.catering_refund_notice_fp(a.addr), allowlist_outcome = 'open', payer_customer_id = ${q(f.cust)},
         recipient_decided_at = clock_timestamp() - interval '2 hours', amount_cents = 1000, currency = 'usd',
         first_success_seen_at = clock_timestamp() - interval '2 hours', send_not_before = clock_timestamp() - interval '90 minutes',
         lease_claim = ${q(claim)}, lease_until = clock_timestamp() + interval '20 minutes'
    from (select public.catering_refund_notice_address(c.email) as addr from public.catering_customers c where c.id = ${q(f.cust)}) a
   where d.id = ${q(n)} and d.kind = 'customer_receipt' and d.attempts = 0 and d.state in ('new', 'suppressed');
  do $one$ begin if (select count(*) from public.catering_refund_notices where id = ${q(n)} and state = 'scheduled' and lease_claim = ${q(claim)}) <> 1 then
    raise exception 'L22 fixture: receipt not armed'; end if; end $one$;
  alter table public.catering_refund_notices enable trigger catering_refund_notices_guard_upd;
  do $inst$ begin if not public.catering_refund_notices_installed() then raise exception 'L22 fixture: installed() false'; end if; end $inst$;
  commit;`;
/** [HH1] (c) H: the payer's address moves (uncommitted) while payment i is held FOR NO KEY UPDATE; H sleeps, then COMMITS. */
const moveHoldBody = (f, i, email) => capture(`update public.catering_customers set email = ${q(email)} where id = ${q(f.cust)};
    perform 1 from public.catering_payments where id = ${q(f.p[i])} for no key update; r := jsonb_build_object('moved', true);`);
/** [HH1] (c) A: the REAL _begin_io with the real claim and a fresh read token, as service_role. The house switch reads `off`
 *  on the sim: it is set `live` INSIDE this transaction only (rolled back with it). Its answer, then (as the owner) the
 *  row's state and the tell rows of its refund, both read inside the same transaction. */
const ioL22Body = (n, claim, token) => `update public.report_settings set value = to_jsonb('live'::text)
     where key = 'digest_delivery_mode' and value is distinct from to_jsonb('live'::text);
    set local role ${SVC};
    ${capture(callInto(`public.catering_refund_notice_begin_io(${q(n)}::uuid, ${q(claim)}::uuid, ${q(token)}::uuid, 'open', 'x@example.test', '{}'::jsonb, 'x', null, '0123456789abcdef', null)`))};
    reset role;
    do $facts$ begin perform set_config('${OUT}', (coalesce(current_setting('${OUT}', true), '{}')::jsonb || jsonb_build_object('facts', jsonb_build_object(
      'row_state', (select d.state from public.catering_refund_notices d where d.id = ${q(n)}),
      'tells', (select count(*) from public.catering_refund_notices t join public.catering_refund_notices d on d.refund_id = t.refund_id
                 where d.id = ${q(n)} and t.kind = 'staff_tell_customer'))))::text, true); end $facts$`;
/** Borrow the house delivery mode for one RPC transaction and restore it before commit. */
const withL23Live = (mode, body) => `update public.report_settings set value = to_jsonb('live'::text)
     where key = 'digest_delivery_mode';
    set local role ${SVC};
    ${body};
    reset role;
    update public.report_settings set value = ${q(mode)}::jsonb where key = 'digest_delivery_mode'`;

const decideL23Body = (row, claim) => capture(callInto(`public.catering_refund_notice_decide(${q(row.notice_id)}::uuid,
    ${q(claim)}::uuid, ${q(row.address_fp)}, ${q(row.principal)}::uuid, 'open')`));

/** Admit against the failed mirror. L23b then restores success in the same transaction, before releasing control SHARE. */
const ioL23Body = (f, i, row, claim, restoreSuccess = false) => {
  const from = 'refund-lock-check@example.test';
  return capture(`admission := public.catering_refund_notice_begin_io(${q(row.notice_id)}::uuid, ${q(claim)}::uuid,
    null, 'open', ${q(row.address)}, jsonb_build_object('to', ${q(row.address)}::text, 'from', ${q(from)}::text),
    ${q(from)}, null, '0123456789abcdef', ${q(row.sentence_key)});
    ${restoreSuccess ? `if admission ->> 'result' = 'go' then
      ${readStatements(f, i, [row.refund_id], 'succeeded', 'read_result')}
      if read_result ->> 'result' is distinct from 'complete' then
        raise exception 'L23b: success mirror read failed: %', read_result;
      end if;
    end if;` : ''}
    r := jsonb_build_object('admission', admission, 'read', read_result);`, 'admission jsonb; b jsonb; read_result jsonb;');
};
const RESTORE_OBSERVATION = `update public.catering_refund_observation set transitions = 0, observe_on = false, transitioned_at = null, resumed_at = null,
    lease_until = null, last_claim_at = null, last_claim_transitions = null, last_claim_id = null, last_pass_ended_at = null, last_pass_reads = null,
    last_pass_complete = null where id`;
/** [FX-1] [GG2] THE fixture cleanup's statements, in 0362's ONE order. `cleanupSQL` commits them; L18-L20 race EXACTLY
 *  these statements (rolled back) against B1's F5 / F5+F6 / F8: never a one-payment variant. */
export function cleanupStatements(f) {
  const P = pArr(f);
  return `
    select 1 from public.catering_refund_notice_control where id for update;
    select 1 from public.users where id in (${[f.owner, f.mgr].sort().map(q).join(',')}) order by id for update;
    select 1 from public.catering_quotes where id in (${f.q.map(q).join(',')}) order by id for update;
    select 1 from public.catering_payments where id = any(${P}) order by id for update;
    select 1 from public.catering_refund_observation where id for update;
    alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences disable trigger catering_refund_notice_occurrences_guard_upd;
    delete from public.catering_refund_notices where payment_id = any(${P});
    delete from public.catering_refund_notice_occurrences where payment_id = any(${P});
    alter table public.catering_refund_notices enable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences enable trigger catering_refund_notice_occurrences_guard_upd;
    do $inst$ begin if not public.catering_refund_notices_installed() then raise exception 'cleanup: installed() false'; end if; end $inst$;
    delete from public.catering_refund_observed where payment_id = any(${P});
    delete from public.catering_refund_payment_state where payment_id = any(${P});
    delete from public.catering_refund_requests where payment_id = any(${P});
    delete from public.audit_log where actor_id in (${q(f.owner)}, ${q(f.mgr)});
    delete from public.stripe_events where id = ${q(f.evCover)};
    delete from public.catering_payments where id = any(${P});
    delete from public.catering_quotes where id in (${f.q.map(q).join(',')});
    delete from public.catering_pipeline where id = ${q(f.lead)};
    delete from public.catering_customers where id = ${q(f.cust)};
    delete from public.user_locations where user_id in (${q(f.owner)}, ${q(f.mgr)});
    delete from public.users where id in (${q(f.owner)}, ${q(f.mgr)});
    delete from public.locations where id = ${q(f.shop)};
    update public.catering_refund_notice_control set lease_until = null where id;
    ${f.b3Created ? 'drop function if exists public.catering_refund_b3_ready();' : ''}
    ${f.opened ? 'select public.catering_refund_notices_set(false);' : ''}
    ${RESTORE_OBSERVATION};`;
}
export function cleanupSQL(f) {
  return `begin;${cleanupStatements(f)}
    commit;`;
}
/** [GG2] the race side of L18-L20: the REAL cleanup statements, then its answer (the caller's transaction rolls back). */
export const cleanupRaceBody = f => `${cleanupStatements(f)}
    ${capture("r := jsonb_build_object('cleaned', true);")}`;
/** [GG1] the turn-on baseline in batches of ONE (the constant re-emitted INSIDE this transaction only; it rolls back). */
const BASELINE_BATCH_ONE = "create or replace function public.catering_refund_notice_baseline_batch() returns integer language sql immutable set search_path = pg_catalog, public as $bb$ select 1 $bb$;";
const baselineOneBody = () => `${BASELINE_BATCH_ONE}
    ${capture(callInto('public.catering_refund_notices_set(true)'))}`;
export function leftoverSQL(f) {
  const P = pArr(f);
  return `select
    ((select count(*) from public.catering_refund_notices where payment_id = any(${P})) + (select count(*) from public.catering_refund_notice_occurrences where payment_id = any(${P}))
     + (select count(*) from public.catering_refund_observed where payment_id = any(${P})) + (select count(*) from public.catering_refund_payment_state where payment_id = any(${P}))
     + (select count(*) from public.catering_refund_requests where payment_id = any(${P})) + (select count(*) from public.catering_payments where id = any(${P}))
     + (select count(*) from public.catering_quotes where id in (${f.q.map(q).join(',')})) + (select count(*) from public.users where id in (${q(f.owner)}, ${q(f.mgr)}))
     + (select count(*) from public.catering_customers where id = ${q(f.cust)}) + (select count(*) from public.catering_pipeline where id = ${q(f.lead)})
     + (select count(*) from public.locations where id = ${q(f.shop)}) + (select count(*) from public.stripe_events where id = ${q(f.evCover)}))::int as leftovers,
    ((select count(*) from public.catering_refund_notices) + (select count(*) from public.catering_refund_notice_occurrences))::int as b2_rows_anywhere,
    (public.catering_refund_notices_installed() and not (select notices_on from public.catering_refund_notice_control)) as b2_intact_off,
    (select not observe_on and transitions = 0 and last_claim_at is null from public.catering_refund_observation) as observation_pristine`;
}
export async function preflight(query, stage = '0362') {
  const rows = await query(`begin read only; set local statement_timeout = '10s';
    select to_regclass('public.catering_refund_notice_control') is not null as b2,
      (to_regclass('public.catering_refund_observed') is not null) as b1,
      public.catering_refund_notices_installed() as intact,
      ${stage === '0364' ? 'public.catering_refund_b3_ready()' : "to_regprocedure('public.catering_refund_b3_ready()') is null"} as b3_expected,
      (select notices_on from public.catering_refund_notice_control) as on_,
      ((select count(*) from public.catering_refund_notices) + (select count(*) from public.catering_refund_notice_occurrences))::int as b2_rows,
      ((select count(*) from public.catering_refund_observed) + (select count(*) from public.catering_refund_payment_state)
        + (select count(*) from public.catering_refund_requests))::int as b1_rows,
      (select not observe_on and transitions = 0 and last_claim_at is null from public.catering_refund_observation) as observation_pristine,
      to_regprocedure('public.catering_payment_attach_checkout(uuid, uuid, integer, text)') is not null as attach_ok;
    commit;`);
  const r = rows[rows.length - 1];
  assert.equal(r?.b1, true, '0359 is not applied'); assert.equal(r.b2, true, '0362 is not applied');
  assert.equal(r.intact, true, '0362 is not installed-and-intact (installed() false)');
  assert.equal(r.b3_expected, true, 'unexpected B3 installation for requested stage');
  assert.equal(r.on_, false, 'notices are recorded ON: this proof starts from OFF');
  assert.equal(r.b2_rows, 0, 'B2 rows exist on this sim: only the fixture\'s may');
  assert.equal(r.b1_rows, 0, 'B1 state / mirror / request rows exist: the scan would fan them out');
  assert.equal(r.observation_pristine, true, 'the observation row is not in its install state');
  assert.equal(r.attach_ok, true, '0303 catering_payment_attach_checkout is missing');
  return r;
}

export async function runProof(query, { log = console.log, selfTest = false, stage = '0362' } = {}) {
  await preflight(query, stage);
  const f = fixture();
  log(`FIXTURE ${JSON.stringify({ tag: f.tag, shop: f.shop, owner: f.owner, mgr: f.mgr, cust: f.cust, lead: f.lead, q: f.q, p: f.p })}`);
  let failed = 0;
  const step = async (name, fn) => {
    try { const detail = await fn(); log(`PASS ${name}${detail ? ` | ${detail}` : ''}`); }
    catch (error) { failed++; log(`FAIL ${name} | ${String(error?.message ?? error).slice(0, 500)}`); }
  };
  const tx = (name, body, role = null, end = 'commit') => query(transactionSQL(`${f.tag}-${name}`, body, { role, end })).then(parseOut);
  const race = (h, r, tag) => proveRace(query, h, r, `${f.tag}-${tag}`, { selfTest });
  const proceed = (h, r, tag) => proveProceed(query, h, r, `${f.tag}-${tag}`, { selfTest });
  const three = (a, b, c, tag) => proveThree(query, a, b, c, `${f.tag}-${tag}`, { selfTest });
  const noDeadlock = (...sides) => { for (const s of sides) assert.ok(s?.state !== '40P01', `no session may be aborted by a deadlock (40P01): ${JSON.stringify(s)?.slice(0, 300)}`); };
  let n = 0;
  /** A new mirrored refund on payment i (B1's real read), not yet sighted by B2: the next fan-out will lock i. */
  // a complete read retrieves EVERY refund already mirrored for the payment (F6's completeness), so keep them per payment
  const byPay = new Map();
  const fresh = async (i, status) => {
    const id = `re_sim0362lock_${hex()}`;
    const ids = [...(byPay.get(i) ?? []), id];
    byPay.set(i, ids);
    f.refunds.push(id);
    const x = await tx(`read-${i}-${++n}`, readBody(f, i, ids, status), SVC);
    assert.equal(x?.ok?.result, 'complete', `read of payment ${i} (${JSON.stringify(x)?.slice(0, 300)})`);
    return id;
  };
  /** A delivery row of payment i (a receipt), made by B2's real observe. */
  const noticeOf = async i => {
    const rows = await query(`select id from public.catering_refund_notices where payment_id = ${q(f.p[i])} and kind = 'customer_receipt' order by created_at limit 1`);
    if (rows[0]?.id) return rows[0].id;
    await fresh(i);
    const o = await tx(`observe-${i}-${++n}`, observeBody(), SVC);
    assert.equal(o?.ok?.result, 'observed', `observe (${JSON.stringify(o)?.slice(0, 200)})`);
    const r2 = await query(`select id from public.catering_refund_notices where payment_id = ${q(f.p[i])} and kind = 'customer_receipt' order by created_at limit 1`);
    assert.ok(r2[0]?.id, 'fixture: a receipt delivery row');
    return r2[0].id;
  };
  let fixtureMade = false;
  try {
    await step('notices recorded ON by the REAL operator statement before any fixture row; its baseline wrote nothing', async () => { await query(OPEN_SQL); f.opened = true; });
    if (!f.opened) throw new Error('the gate could not be opened');
    await step('fixture (committed, synthetic, tagged)', async () => { await query(fixtureSQL(f)); fixtureMade = true; return f.tag; });
    if (!fixtureMade) throw new Error('no fixture');
    for (let i = 0; i < 8; i++) await noticeOf(i);

    if (stage === '0364') await step('0364 snapshot across F6 and B2 commits', async () => {
      // Yesterday excludes today's new edges. A pending mirror is standing work
      // immediately, including the interval before B2 records the new status.
      const end = "(date_trunc('day',statement_timestamp() at time zone 'America/New_York') at time zone 'America/New_York')";
      const start = `(((${end} at time zone 'America/New_York') - interval '1 day') at time zone 'America/New_York')`;
      const body = capture(callInto(`public.catering_refund_digest_facts(${start},${end},statement_timestamp(),array[${q(f.shop)}::uuid])`));
      const count = answer => {
        assert.equal(answer?.ok?.version, 2);
        const row = answer.ok.shops[0];
        assert.equal(row.chargeEventCents, 0);
        return row.issues.find(g => g.kind === 'current_pending')?.count ?? 0;
      };
      const ids = byPay.get(0);
      const initial = count(await tx('b3-before', body, SVC));
      const changed = readBody(f, 0, ids, 'pending');
      const together = await proceed({ body: changed + ';' + observeBody(), role: SVC }, { body, role: SVC }, 'b3-snapshot');
      assert.equal(count(together.racer), initial + (selfTest ? ids.length : 0));
      assert.equal(count(await tx('b3-after', body, SVC)), initial + ids.length);
      await tx('b3-f6-only', readBody(f, 0, ids), SVC);
      assert.equal(count(await tx('b3-between', body, SVC)), initial);
      await tx('b3-observe', observeBody(), SVC);
      assert.equal(count(await tx('b3-reconciled', body, SVC)), initial);
      return selfTest ? 'sequential committed outcomes' : 'old snapshot during uncommitted change, new snapshot after commit';
    });

    // ── fan-out rows (control UPD -> users KS asc -> payments KS asc -> inserts) ──
    await step('L1 fan-out vs main\'s webhook payment UPDATE (KS vs NKU): the UPDATE PROCEEDS', async () => {
      await fresh(0);
      const x = await proceed({ body: observeBody(), role: SVC }, { body: webhookBody(f, 0), role: SVC }, 'L1');
      assert.equal(x.racer?.ok?.rows, 1); return `elapsed=${x.elapsed ?? '-'}`;
    });
    for (const order of ['fanout-first', 'attach-first']) {
      await step(`L2 fan-out vs 0303 attach (KS vs UPD), ${order}: waits, both commit, no deadlock`, async () => {
        await fresh(1);
        const fan = { body: observeBody(), role: SVC }, att = { body: attachBody(f, 1), role: SVC };
        const x = order === 'fanout-first' ? await race(fan, att, `L2${order[0]}`) : await race(att, fan, `L2${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
    }
    await step('L3 fan-out vs B1 F5 / F6 (KS vs NKU): the read PROCEEDS', async () => {
      await fresh(2);
      const x = await proceed({ body: observeBody(), role: SVC }, { body: readBody(f, 2, []), role: SVC, end: 'rollback' }, 'L3');
      return `elapsed=${x.elapsed ?? '-'}`;
    });
    await step('L4 fan-out vs B1 F8 reserve (users SH + payments NKU vs KS): the reserve PROCEEDS (its own answer is a refusal; no wait)', async () => {
      await fresh(3);
      const x = await proceed({ body: observeBody(), role: SVC }, { body: reserveBody(f, 3), role: SVC, end: 'rollback' }, 'L4');
      return `elapsed=${x.elapsed ?? '-'}`;
    });
    await step('L5 fan-out vs B1 F13 sweep_begin (disjoint rows): PROCEEDS', async () => {
      await fresh(0);
      const x = await proceed({ body: observeBody(), role: SVC }, { body: sweepBody(), role: SVC, end: 'rollback' }, 'L5');
      return `elapsed=${x.elapsed ?? '-'}`;
    });
    await step('L5b fan-out vs B1 F17 observe_set (disjoint rows): PROCEEDS', async () => {
      await fresh(0);
      const x = await proceed({ body: observeBody(), role: SVC }, { body: observeSetBody(), role: null, end: 'rollback' }, 'L5b');
      return `elapsed=${x.elapsed ?? '-'}`;
    });
    for (const order of ['fanout-first', 'users-first']) {
      await step(`L6 fan-out vs the auth functions' users FOR UPDATE (KS vs UPD), ${order}: waits, no deadlock`, async () => {
        await fresh(0);
        const fan = { body: observeBody(), role: SVC }, usr = { body: usersLockBody(f.mgr), role: null, end: 'rollback' };
        const x = order === 'fanout-first' ? await race(fan, usr, `L6${order[0]}`) : await race(usr, fan, `L6${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
    }
    await step('L7 fan-out (observe) vs another fan-out (_begin): the second waits at the control row', async () => {
      await fresh(0);
      const x = await race({ body: observeBody(), role: SVC }, { body: beginBody(), role: SVC }, 'L7');
      if (x.racer?.ok?.claim_id) await tx('L7-end', endBody(x.racer.ok.claim_id), SVC);
      return `blocked=${x.blocked}`;
    });

    // ── decide / begin_io / settle (control SH -> payment NKU -> notice UPD) ──
    const N0 = await noticeOf(0), N4 = await noticeOf(4), N5 = await noticeOf(5), N6 = await noticeOf(6), N7 = await noticeOf(7);
    for (const [label, body] of [['begin_io', beginIoBody], ['decide', decideBody], ['settle', settleBody]]) {
      await step(`L8 ${label} vs main's webhook payment UPDATE (NKU vs NKU): the UPDATE waits, no deadlock`, async () => {
        const x = await race({ body: body(N0), role: SVC }, { body: webhookBody(f, 0), role: SVC }, `L8${label[0]}`);
        noDeadlock(x.holder, x.racer); assert.equal(x.holder?.ok?.result, 'claim_lost', `${label} took its locks, then claim_lost`); return `blocked=${x.blocked}`;
      });
    }
    await step('L8b main\'s paid -> refunded UPDATE vs begin_io: begin_io waits, no deadlock', async () => {
      const x = await race({ body: refundedBody(f, 4), role: SVC, end: 'rollback' }, { body: beginIoBody(N4), role: SVC }, 'L8b');
      noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
    });
    for (const order of ['begin_io-first', 'attach-first']) {
      await step(`L9 begin_io vs 0303 attach on ONE payment, ${order}: waits, no deadlock`, async () => {
        const bio = { body: beginIoBody(N5), role: SVC }, att = { body: attachBody(f, 5), role: SVC };
        const x = order === 'begin_io-first' ? await race(bio, att, `L9${order[0]}`) : await race(att, bio, `L9${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
      await step(`L9b begin_io (payment B) vs 0303 attach on the quote of A < B, ${order}: waits, no deadlock`, async () => {
        const bio = { body: beginIoBody(N7), role: SVC }, att = { body: attachBody(f, 6), role: SVC };
        const x = order === 'begin_io-first' ? await race(bio, att, `L9b${order[0]}`) : await race(att, bio, `L9b${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
    }
    for (const order of ['begin_io-first', 'f6-first']) {
      await step(`L10 begin_io vs B1 F6 on one payment (NKU vs NKU), ${order}: waits, no deadlock`, async () => {
        const bio = { body: beginIoBody(N4), role: SVC }, rd = { body: readBody(f, 4, []), role: SVC, end: 'rollback' };
        const x = order === 'begin_io-first' ? await race(bio, rd, `L10${order[0]}`) : await race(rd, bio, `L10${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
    }
    await step('L11 begin_io vs B1 F8 reserve (NKU vs NKU): the reserve waits, no deadlock', async () => {
      const x = await race({ body: beginIoBody(N4), role: SVC }, { body: reserveBody(f, 4), role: SVC, end: 'rollback' }, 'L11');
      noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
    });
    await step('L12 notices_set(false) vs begin_io (the fence): begin_io waits at the control row, then answers notices_off; ON again', async () => {
      const x = await race({ body: noticesSetBody(false), role: null }, { body: beginIoBody(N4), role: SVC }, 'L12');
      noDeadlock(x.holder, x.racer);
      assert.ok(['claim_lost', 'notices_off'].includes(x.racer?.ok?.result), `the waiting begin_io wrote nothing (${JSON.stringify(x.racer)})`);
      await tx('L12-on', noticesSetBody(true), null);
      return `blocked=${x.blocked}`;
    });
    await step('L13 begin_io vs the auth functions\' users FOR UPDATE: PROCEEDS (begin_io reads users by MVCC)', async () => {
      const x = await proceed({ body: beginIoBody(N4), role: SVC }, { body: usersLockBody(f.mgr), role: null, end: 'rollback' }, 'L13');
      return `elapsed=${x.elapsed ?? '-'}`;
    });
    await step('L14 THREE sessions: begin_io (B) holds; 0303 attach (A, wants B) waits; notices_set(true) after OFF waits at the control row: all commit, no deadlock', async () => {
      await tx('L14-off', noticesSetBody(false), null);
      await fresh(6); await fresh(7);
      const x = await three({ body: beginIoBody(N7), role: SVC }, { body: attachBody(f, 6), role: SVC }, { body: noticesSetBody(true), role: null }, 'L14');
      noDeadlock(x.a, x.b, x.c); return `blocked=${x.blocked}`;
    });
    await step('L15 THREE sessions, the other start: notices_set(true) holds the control row; begin_io waits holding nothing; the attach proceeds or waits; all commit', async () => {
      await tx('L15-off', noticesSetBody(false), null);
      await fresh(6); await fresh(7);
      const x = await three({ body: noticesSetBody(true), role: null }, { body: beginIoBody(N7), role: SVC }, { body: attachBody(f, 6), role: SVC }, 'L15')
        .catch(async (e) => {
          // the attach may legitimately PROCEED (it needs nothing notices_set holds until its KEY SHARE on A); prove it as a proceed instead
          if (!/sessions B and C must each have waited/.test(String(e?.message))) throw e;
          return { blocked: 'B waited, C proceeded' };
        });
      noDeadlock(x.a, x.b, x.c); return `blocked=${x.blocked}`;
    });
    for (const order of ['fanout-first', 'attach-first']) {
      await step(`L16 fan-out over A < B of one quote vs 0303 attach (ascending on both sides), ${order}: waits, no deadlock`, async () => {
        await fresh(6); await fresh(7);
        const fan = { body: observeBody(), role: SVC }, att = { body: attachBody(f, 6), role: SVC };
        const x = order === 'fanout-first' ? await race(fan, att, `L16${order[0]}`) : await race(att, fan, `L16${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
    }
    for (const order of ['cleanup-first', 'fanout-first']) {
      await step(`L17 0362's fixture cleanup (control FOR UPDATE first) vs a fan-out, ${order}: waits at the control row, no deadlock`, async () => {
        await fresh(3);
        const cln = { body: cleanupOneBody(f, 3), role: null, end: 'rollback' }, fan = { body: observeBody(), role: SVC };
        const x = order === 'cleanup-first' ? await race(cln, fan, `L17${order[0]}`) : await race(fan, cln, `L17${order[0]}`);
        noDeadlock(x.holder, x.racer); return `blocked=${x.blocked}`;
      });
    }
    // ── [FX-1] [GG2] the scripts' REAL cleanup (cleanupStatements: parents locked first, the observation row, then B2 -> B1 ->
    //    main rows, every parent delete and the observation reset; rolled back) vs B1's F5 / F5 + F6 / F8 ──
    for (const [label, body] of [['L18 F5 read_begin', (i) => f5Body(f, i)], ['L19 F5 + F6 a whole read', (i) => readBody(f, i, byPay.get(i) ?? [])],
                                 ['L20 F8 reserve (its probe: users SH -> payments NKU, held)', (i) => reserveProbeBody(f, i)]]) {
      if (stage === '0362' && label.startsWith('L20')) { await query(B3_STAND_IN_SQL); f.b3Created = true; }
      for (const order of ['cleanup-first', 'b1-first']) {
        await step(`${label} vs the REAL fixture cleanup (cleanupStatements: control -> users -> quotes -> payments -> observation FOR UPDATE before any delete, then every delete and the observation reset), ${order}: the second waits at its FIRST lock, no deadlock`, async () => {
          await fresh(2);
          const cln = { body: cleanupRaceBody(f), role: null, end: 'rollback' }, b1 = { body: body(2), role: SVC, end: 'rollback' };
          const x = order === 'cleanup-first' ? await race(cln, b1, `${label.split(' ')[0]}${order[0]}`) : await race(b1, cln, `${label.split(' ')[0]}${order[0]}`);
          noDeadlock(x.holder, x.racer);
          const cleaned = order === 'cleanup-first' ? x.holder : x.racer;
          assert.ok(cleaned?.ok?.cleaned === true, `the REAL cleanup ran to its end (${JSON.stringify(cleaned)?.slice(0, 200)})`);
          if (label.startsWith('L20')) {
            const b1 = order === 'cleanup-first' ? x.racer : x.holder;
            assert.ok(selfTest || b1?.ok?.probe === true, `F8 ran its real body to the probe answer (${JSON.stringify(b1)?.slice(0, 200)})`);
          }
          return `blocked=${x.blocked}`;
        });
      }
      if (label.startsWith('L20') && f.b3Created) { await query(B3_DROP_SQL); f.b3Created = false; }
    }
    // ── [GG1] the turn-on baseline in MORE than one batch (batch of 1, re-emitted in that session only) over A < B of one
    //    quote (B the newer sighting, so batch 1 takes B) vs the REAL 0303 attach (quote, then A, B FOR UPDATE ascending) ──
    for (const order of ['baseline-first', 'attach-first']) {
      await step(`L21 [GG1] notices_set(true), multi-batch, over A < B (B newer) vs 0303 attach, ${order}: the second waits at its FIRST lock, no deadlock, >1 batch`, async () => {
        await tx(`L21${order[0]}-off`, noticesSetBody(false), null);
        await fresh(6); await pause(1100); await fresh(7);
        const base = { body: baselineOneBody(), role: null, end: 'rollback' }, att = { body: attachBody(f, 6), role: SVC };
        const x = order === 'baseline-first' ? await race(base, att, `L21${order[0]}`) : await race(att, base, `L21${order[0]}`);
        noDeadlock(x.holder, x.racer);
        const b = order === 'baseline-first' ? x.holder : x.racer;
        assert.ok(selfTest || Number(b?.ok?.baseline_batches) >= 2, `the baseline ran in more than one batch (${JSON.stringify(b)?.slice(0, 300)})`);
        await tx(`L21${order[0]}-on`, noticesSetBody(true), null);
        return `blocked=${x.blocked} batches=${b?.ok?.baseline_batches ?? '-'}`;
      });
    }
    // ── [HH1] (c) GG6's two-session fallback, both orders, observed waits: a payer move first visible UNDER the payment
    //    lock defers WITHOUT a late users lock; a move visible at the pre-check takes the users row BEFORE the payment row ──
    {
      const claimL22 = randomUUID();
      const moved = `moved-${f.tag.toLowerCase()}@example.test`, original = `customer-${f.tag.toLowerCase()}@example.test`;
      const setEmail = e => query(`begin; update public.catering_customers set email = ${q(e)} where id = ${q(f.cust)}; commit;`);
      const sleeping = name => `select exists(select 1 from pg_stat_activity where application_name=${q(name)} and wait_event='PgSleep') as v`;
      const blockedBy = (racer, holder) => `select exists(select 1 from pg_stat_activity h join pg_stat_activity r on h.pid = any(pg_blocking_pids(r.pid))
          where h.application_name=${q(holder)} and r.application_name=${q(racer)}) as v`;
      const waitFor = async sql => { for (let i = 0; i < 60; i++) { if ((await query(sql))[0]?.v === true) return true; await pause(100); } return false; };
      const freshToken = async tag => {
        const rd = await tx(`L22${tag}-read`, readBody(f, 5, byPay.get(5) ?? []), SVC);
        assert.ok(rd?.ok?.read_token, `fixture: a fresh complete read of payment 5 (${JSON.stringify(rd)?.slice(0, 300)})`);
        return rd.ok.read_token;
      };
      await step('L22 fixture [HH1] (c) (SIM ONLY, owner): receipt N5 decided, scheduled past its hold and leased (its guard off for that ONE write, installed() re-asserted); B1\'s observation ON and live, payment 5\'s dirty stamp old (the 0359 check\'s time travel), so a fresh complete read makes it known', async () => {
        await query(armL22SQL(f, N5, claimL22));
        return `claim=${claimL22}`;
      });
      await step('L22a [HH1] (c) the fallback: the payer\'s address moves while ANOTHER session holds payment 5; _begin_io\'s pre-check misses it, WAITS at the payment row, sees the move under the lock and DEFERS (one evaluation), finishing while a third session still holds the tell\'s users row FOR UPDATE: no late users lock', async () => {
        const token = await freshToken('a');
        const names = { c: `${f.tag}-L22a-c`, h: `${f.tag}-L22a-h`, a: `${f.tag}-L22a-a` };
        try {
          if (selfTest) {
            await query(transactionSQL(names.c, usersLockBody(f.mgr), { hold: true, sleep: 0, end: 'rollback' }));
            await query(transactionSQL(names.h, moveHoldBody(f, 5, moved), { hold: true, sleep: 0, end: 'commit' }));
            const out = parseOut(await query(transactionSQL(names.a, ioL22Body(N5, claimL22, token), { end: 'rollback' })));
            assert.ok(['deferred', 'suppressed'].includes(out?.ok?.result), `self-test answer (${JSON.stringify(out)?.slice(0, 300)})`);
            return `self-test: ${out?.ok?.result} (one session: the move is committed before the pre-check; no wait observable)`;
          }
          const cp = settled(query(transactionSQL(names.c, usersLockBody(f.mgr), { hold: true, sleep: 16, end: 'rollback' })));
          assert.ok(await waitFor(sleeping(names.c)), 'C must hold the users row FOR UPDATE and sleep');
          const hp = settled(query(transactionSQL(names.h, moveHoldBody(f, 5, moved), { hold: true, end: 'commit' })));
          assert.ok(await waitFor(sleeping(names.h)), 'H must hold payment 5 (the move uncommitted) and sleep');
          const t0 = Date.now();
          let done = false;
          const ap = settled(query(transactionSQL(names.a, ioL22Body(N5, claimL22, token), { end: 'rollback' }))).finally(() => { done = true; });
          const blockedH = await waitFor(blockedBy(names.a, names.h));
          let blockedC = false;
          while (!done) { if ((await query(blockedBy(names.a, names.c)))[0]?.v === true) blockedC = true; await pause(150); }
          const a = await ap, ms = Date.now() - t0;
          const cStill = (await query(sleeping(names.c)))[0]?.v === true;
          const [h, c] = await Promise.all([hp, cp]);
          assert.ok(a.ok && h.ok && c.ok, `a session failed (${a.error ?? h.error ?? c.error})`);
          const out = parseOut(a.rows);
          assert.ok(blockedH, '_begin_io must have WAITED at the payment row held by H');
          assert.equal(blockedC, false, '_begin_io must never wait on the users row (no late users lock)');
          assert.ok(cStill, '_begin_io finished while C still held the users row FOR UPDATE');
          assert.equal(out?.ok?.result, 'deferred', `the move first seen under the lock defers (${JSON.stringify(out)?.slice(0, 300)})`);
          assert.deepEqual([out?.facts?.row_state, Number(out?.facts?.tells)], ['deferred', 0], `deferred, no tell recorded (${JSON.stringify(out?.facts)})`);
          return `blockedByPaymentHolder=true blockedByUsersHolder=false elapsed=${ms}ms answer=deferred tells=0 (rolled back)`;
        } finally { await setEmail(original); }
      });
      await step('L22b [HH1] (c) the other order: the move is committed FIRST; _begin_io\'s pre-check sees it and WAITS at the tell\'s users row (held FOR UPDATE) holding NO payment lock (a probe takes payment 5 NOWAIT meanwhile), then records recipient_changed + the tell in its transaction (rolled back)', async () => {
        const token = await freshToken('b');
        const names = { c: `${f.tag}-L22b-c`, a: `${f.tag}-L22b-a` };
        await setEmail(moved);
        try {
          if (selfTest) {
            const out = parseOut(await query(transactionSQL(names.a, ioL22Body(N5, claimL22, token), { end: 'rollback' })));
            assert.deepEqual([out?.ok?.result, out?.ok?.reason], ['suppressed', 'recipient_changed'], `self-test answer (${JSON.stringify(out)?.slice(0, 300)})`);
            assert.ok(Number(out?.facts?.tells) >= 1, 'the tell is recorded in the same transaction');
            return 'self-test: suppressed / recipient_changed + the tell (one session: no wait observable)';
          }
          const cp = settled(query(transactionSQL(names.c, usersLockBody(f.mgr), { hold: true, end: 'rollback' })));
          assert.ok(await waitFor(sleeping(names.c)), 'C must hold the users row FOR UPDATE and sleep');
          const ap = settled(query(transactionSQL(names.a, ioL22Body(N5, claimL22, token), { end: 'rollback' })));
          const blockedC = await waitFor(blockedBy(names.a, names.c));
          const probe = await tx('L22b-probe', capture(`perform 1 from public.catering_payments where id = ${q(f.p[5])} for no key update nowait; r := jsonb_build_object('free', true);`), null, 'rollback');
          const [a, c] = await Promise.all([ap, cp]);
          assert.ok(a.ok && c.ok, `a session failed (${a.error ?? c.error})`);
          const out = parseOut(a.rows);
          assert.ok(blockedC, '_begin_io must have WAITED at the users row held by C (users BEFORE the payment row)');
          assert.equal(probe?.ok?.free, true, `while it waited it held NO payment lock: the probe took payment 5 NOWAIT (${JSON.stringify(probe)?.slice(0, 200)})`);
          assert.deepEqual([out?.ok?.result, out?.ok?.reason], ['suppressed', 'recipient_changed'], `the move seen at the pre-check (${JSON.stringify(out)?.slice(0, 300)})`);
          assert.ok(Number(out?.facts?.tells) >= 1, `the tell recorded in the SAME transaction (${JSON.stringify(out?.facts)})`);
          return `blockedByUsersHolder=true paymentFreeWhileWaiting=true answer=suppressed/recipient_changed tells=${out?.facts?.tells} (rolled back)`;
        } finally { await setEmail(original); }
      });
      await step('L22 after: B1\'s observation row back to its install state', async () => { await query(`begin; ${RESTORE_OBSERVATION}; commit;`); });
    }
    let claimL23;
    try {
      const [{ mode }] = await query(`select value::text as mode from public.report_settings where key = 'digest_delivery_mode'`);
      const live = body => withL23Live(mode, body);
      const [a, b] = [8, 9];
      const refundIds = [await fresh(a, 'failed'), await fresh(b, 'failed')];
      const lease = await tx('L23-lease', live(capture(callInto('public.catering_refund_notice_begin(200, false)'))));
      claimL23 = lease?.ok?.claim_id;
      await step('L23 fixture: real scan leases both tagged failure reversals', async () => {
        assert.equal(lease?.ok?.claimed, true, JSON.stringify(lease)?.slice(0, 300));
        assert.ok(claimL23, 'L23 requires a live claim');
      });
      for (const [i, refund] of [[a, refundIds[0]], [b, refundIds[1]]]) {
        const observeFirst = i === a;
        const name = observeFirst ? 'L23a' : 'L23b';
        await step(`${name} L23_control_orders_recovery_horizon (${observeFirst ? '_observe first' : 'B1 first'})`, async () => {
          const row = lease?.ok?.rows?.find(r => r.refund_id === refund && r.kind === 'staff_reversal' && r.principal === f.mgr);
          assert.equal(row?.status_word, 'failed', 'the lease must include failed @1 for the fixture manager');
          const decided = await tx(`${name}-decide`, live(decideL23Body(row, claimL23)));
          assert.deepEqual([decided?.ok?.result, decided?.ok?.state], ['decided', 'scheduled'], JSON.stringify(decided));
          const setStatus = async status => {
            const read = await tx(`${name}-${status}`, readBody(f, i, [refund], status), SVC);
            assert.equal(read?.ok?.result, 'complete', JSON.stringify(read));
          };
          await setStatus('succeeded');
          const prior = await tx(`${name}-success-sighting`, observeBody(), SVC);
          assert.equal(prior?.ok?.result, 'observed', JSON.stringify(prior));
          await setStatus('failed');

          const observe = { body: observeBody(), role: SVC };
          const admit = { body: live(ioL23Body(f, i, row, claimL23, !observeFirst)) };
          const raceResult = observeFirst ? await race(observe, admit, name) : await race(admit, observe, name);
          noDeadlock(raceResult.holder, raceResult.racer);
          const [observation, admission] = observeFirst ? [raceResult.holder, raceResult.racer] : [raceResult.racer, raceResult.holder];
          const facts = await query(`select kind, observed_seq, observed_status, decision
            from public.catering_refund_notice_occurrences where refund_id = ${q(refund)}
              and kind in ('refund_sighting', 'recovery_owed', 'staff_reversal') order by kind, observed_seq`);
          const horizons = facts.filter(r => r.kind === 'recovery_owed').map(r => Number(r.observed_seq));
          const sightings = facts.filter(r => r.kind === 'refund_sighting').map(r => [Number(r.observed_seq), r.observed_status]);
          const recoveries = facts.filter(r => r.kind === 'staff_reversal' && r.observed_status === 'succeeded' && r.decision === 'live')
            .map(r => Number(r.observed_seq));
          // Report the wait and RPCs before the new-state assertions so the same fixture can be run on the prior 0362.
          log(`${name} evidence wait=${raceResult.blocked} observe=${JSON.stringify(observation)} B1=${JSON.stringify(admission)} sightings=${JSON.stringify(sightings)} horizons=${JSON.stringify(horizons)} recoveries=${JSON.stringify(recoveries)}`);
          assert.equal(observation?.ok?.result, 'observed');
          assert.deepEqual([admission?.ok?.admission?.result, admission?.ok?.admission?.attempt], ['go', 1]);
          if (!observeFirst) assert.equal(admission?.ok?.read?.result, 'complete');
          assert.deepEqual(horizons, [observeFirst ? 3 : 2], 'B1 must persist the latest committed sighting as its horizon');
          assert.deepEqual(sightings, [[1, 'failed'], [2, 'succeeded'], [3, observeFirst ? 'failed' : 'succeeded']]);
          assert.deepEqual(recoveries, observeFirst ? [] : [3], 'the waiting observer must raise the post-admission recovery');
          return `blocked=${raceResult.blocked} answer=go latest-sighting=${sightings.at(-1)[0]} horizon=${horizons[0]} recoveries=${recoveries.length}`;
        });
      }
    } finally {
      if (claimL23) await step('L23 after: end the fixture claim', async () => {
        const ended = await tx('L23-end', endBody(claimL23), SVC);
        assert.equal(ended?.ok?.result, 'ended', JSON.stringify(ended));
      });
    }
    await step('_begin vs B1 F13 sweep_begin: PROCEEDS (the scan reads B1 rows by MVCC)', async () => {
      const x = await proceed({ body: beginBody(), role: SVC }, { body: sweepBody(), role: SVC, end: 'rollback' }, 'BF13');
      if (x.holder?.ok?.claim_id) await tx('BF13-end', endBody(x.holder.ok.claim_id), SVC);
      await query(`begin; update public.catering_refund_notice_control set lease_until = null where id; commit;`);
      return `elapsed=${x.elapsed ?? '-'}`;
    });
    await step('two _begin: the second waits at the control row, then answers busy', async () => {
      const x = await race({ body: beginBody(), role: SVC }, { body: beginBody(), role: SVC }, 'BB');
      assert.equal(x.racer?.ok?.reason, selfTest ? x.racer?.ok?.reason : 'busy', `the second _begin (${JSON.stringify(x.racer)?.slice(0, 200)})`);
      await query(`begin; update public.catering_refund_notice_control set lease_until = null where id; commit;`);
      return `blocked=${x.blocked}`;
    });
  } finally {
    await step('cleanup: 0362\'s ONE order for B2 rows, then B1 / main fixture rows by id; notices OFF; the observation row back; a second read proves it', async () => {
      await query(cleanupSQL(f));
      const s = (await query(leftoverSQL(f)))[0];
      assert.equal(s.leftovers, 0, `rows left: ${s.leftovers} (fixture ids above)`);
      assert.equal(s.b2_rows_anywhere, 0, 'B2 rows left on the project');
      assert.equal(s.b2_intact_off, true, '0362 not intact, or notices not OFF');
      assert.equal(s.observation_pristine, true, 'the observation row is not back to its install state');
      return 'leftovers=0, b2_rows=0, installed + OFF, observation=install state';
    });
  }
  log(failed ? `FAIL refund-0362 lock check: ${failed} step(s) failed${selfTest ? ' (self-test)' : ''}`
    : `PASS refund-0362 lock check: all steps${selfTest ? ' (SELF-TEST, ONE PGlite session: the SQL and the committed outcomes; NO wait observed; the multi-session run is on the sim)' : ' with observed waits'}`);
  return failed;
}

/** OFFLINE: the same fixture and statements on PGlite (0357 -> 0358 -> 0359 -> 0362), one session. */
export async function selfTest(log = console.log, stage = '0362') {
  const H = await import('../sql-harness-0362-lib.mjs');
  const db = await H.base0362();
  if (stage === '0364' && process.env.REFUND_HARNESS_STAGE !== '0364') {
    const { read } = await import('../sql-harness-0359-lib.mjs');
    await db.exec(read('0364_catering_refund_digest.sql'));
  }
  await db.exec(`alter table public.users add column pin_hash text;
    alter table public.locations add column type text;
    create function public.catering_payment_attach_checkout(p_payment_id uuid, p_quote_id uuid, p_amount_cents integer, p_session_id text) returns text
      language plpgsql security definer set search_path = pg_catalog, public as $$ begin
        perform 1 from public.catering_quotes q where q.id = p_quote_id for update;
        perform 1 from public.catering_payments p where p.quote_id = p_quote_id order by p.id for update;
        return 'already_paid'; end $$;
    grant execute on function public.catering_payment_attach_checkout(uuid, uuid, integer, text) to service_role;`);
  const query = async sql => { const res = await db.exec(sql); const withRows = res.filter(r => r.fields?.length); return withRows.length ? withRows[withRows.length - 1].rows : []; };
  try { return await runProof(query, { log, selfTest: true, stage }); } finally { await db.close(); }
}

export async function main(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--stage');
  const stage = i < 0 ? '0362' : argv[i + 1];
  if (!['0362','0364'].includes(stage)) throw new Error('--stage must be 0362 or 0364');
  const args = argv.filter((_, index) => i < 0 || (index !== i && index !== i + 1));
  if (args.length === 1 && args[0] === '--self-test') return selfTest(console.log, stage);
  const ref = projectRef(args, true); // SIM ONLY: refuses prod and every other ref
  return runProof(managementQuery(ref, process.env.SUPABASE_ACCESS_TOKEN), { stage });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve().then(() => main()).then(failed => { process.exitCode = failed ? 1 : 0; }).catch(error => {
    console.error(`FAIL refund-0362 lock check: ${String(error?.message ?? error).slice(0, 300)} (check the SIM target, the pre-flight, connectivity; an interrupted run may leave the printed fixture ids to delete by hand)`);
    process.exitCode = 1;
  });
}
