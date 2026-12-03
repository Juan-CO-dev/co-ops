/** Offline acceptance of the installed 0364 contract on the real B1 + B2 round 4 schema. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { refundEventAmounts } from "../lib/catering/refund-events-shared.ts";
import { base0362 } from "./sql-harness-0362-lib.mjs";
import { asService, observing, read, world, refundOf, listsOf, rpc } from "./sql-harness-0359-kit.mjs";
import { fx, noticesSet } from "./sql-harness-0362-kit.mjs";

const sql = readFileSync(new URL("../supabase/migrations/0364_catering_refund_digest.sql", import.meta.url), "utf8");
const factsName = "catering_refund_digest_facts";
const db = await base0362();
try {
  if (process.env.REFUND_HARNESS_STAGE !== "0364") await db.exec(sql);
  const w = await world(db);
  const payment = await w.pay(await w.quote(), "full", 100000);
  const other = await w.pay(await w.quote(w.other), "full", 100000);
  const start = "2020-11-01T04:00:00Z";
  const end = "2020-11-02T05:00:00Z";
  const asOf = "2020-11-02T12:00:00Z";
  const fixture = [];
  function event(id, pay, at, amount, recordedAt = at) {
    fixture.push({ stripe_event_id: id, payment_id: pay.id, refunded_at: at, cumulative_refunded_cents: amount, recorded_at: recordedAt });
  }
  event("prior", payment, "2020-10-31T12:00:00Z", 200);
  event("partial", payment, start, 450);
  // A lower cumulative can have a later approximate timestamp. The twin requires the whole history.
  event("approx", payment, end, 300);
  event("evt_z", payment, "2020-11-01T05:00:00.000111Z", 600);
  event("evt_a", payment, "2020-11-01T05:00:00.000999Z", 600);
  event("other", other, start, 99999);
  event("after_composition", payment, start, 500, "2020-11-02T13:00:00Z");
  for (let i = 1; i <= 1100; i++) event(`evt_series_${i}`, payment, "2020-11-02T04:59:59Z", 600 + i);
  await db.query(`insert into public.catering_payment_refund_events
    (stripe_event_id, payment_id, refunded_at, cumulative_refunded_cents, recorded_at, refunded_at_approximate)
    select stripe_event_id, payment_id, refunded_at, cumulative_refunded_cents, recorded_at, stripe_event_id = 'partial'
    from jsonb_to_recordset($1) as e(stripe_event_id text, payment_id uuid, refunded_at timestamptz,
                                      cumulative_refunded_cents bigint, recorded_at timestamptz)`, [JSON.stringify(fixture)]);
  async function notice(id, pay, shop, state, reason, kind = state === "no_recipient" ? "staff_tell_customer" : "customer_receipt") {
    const recipient = kind === "customer_receipt" ? "customer" : "none";
    const occ = await fx(db, `insert into public.catering_refund_notice_occurrences
      (kind, occurrence_key, decision, payment_id, location_id, refund_id, trigger_at, created_at)
      values ($5, $1, 'live', $2, $3, $1, $4, $4) returning id`, [id, pay.id, shop, start, kind]);
    await fx(db, `insert into public.catering_refund_notices
      (occurrence_id, kind, recipient_key, payment_id, refund_id, language, policy_mode, policy_decided_at,
       state, reason, created_at, settled_at)
      values ($1, $8, $9, $2, $3, 'en', 'preview', $4, $5, $6, $4, $7)`,
      [occ.rows[0].id, pay.id, id, start, state, reason, state === "no_recipient" ? null : start, kind, recipient]);
  }
  await notice("re_uncovered", payment, w.shop, "no_recipient", null);
  await notice("re_other_shop", other, w.other, "no_recipient", null);
  await notice("re_timeout", payment, w.shop, "timeout", "evaluation_timeout");
  await notice("re_changed", payment, w.shop, "suppressed", "recipient_changed");
  await notice("re_payer", payment, w.shop, "suppressed", "payer_mismatch");
  await notice("re_unknown", payment, w.shop, "delivery_unknown", "cutoff_reached");
  await w.pay(await w.quote(), "full", 1800, { status: "due", session: "cs_test_digest_open" });

  // F6 overwrites
  // the previous complete stamp on the next scan. There is no refund occurrence for either empty read.
  const empty = await w.pay(await w.quote(), "full", 650);
  await observing(db);
  const completeStamp = async () => (await db.query(`select last_complete_read_recorded_at::text as stamp
    from public.catering_refund_payment_state where payment_id = $1`, [empty.id])).rows[0].stamp;
  assert.equal((await read(db, empty)).result, "complete");
  const firstStamp = await completeStamp();
  assert.equal((await read(db, empty)).result, "complete");
  assert.notEqual(await completeStamp(), firstStamp);
  assert.equal((await db.query("select count(*)::integer as n from public.catering_refund_notice_occurrences where payment_id = $1", [empty.id])).rows[0].n, 0);
  console.log("CONFIRMED on real F6: second empty read replaces the complete stamp; neither read has a B2 occurrence.");

  const args = [start, end, asOf, [w.shop]];
  const facts = (params = args) => rpc(db, factsName, params);
  const groups = (shop) => Object.fromEntries(shop.issues.map(({kind, count}) => [kind, count]));
  const tomorrow = [end, "2020-11-03T05:00:00Z", "2020-11-03T12:00:00Z", [w.shop]];
  async function checkDay(label, expected, params = args) {
    const report = await facts(params);
    assert.equal(report.version, 2, label);
    const issues = groups(report.shops[0]);
    for (const [kind, count] of Object.entries(expected)) assert.equal(issues[kind] ?? 0, count, label + " " + kind);
    console.log("PASS", label);
    return report.shops[0];
  }
  const scoped = await facts();
  assert.equal(scoped.source, "charge_events");
  assert.equal(scoped.coverage.noticesOn, false);
  assert.deepEqual(await rpc(db, "catering_refund_b3_ready"), true);
  assert.equal(await rpc(db, "catering_refund_notices_installed"), true);
  assert.equal(await rpc(db, "catering_refund_parts_ready"), false);

  // Use the installed body itself for the row-by-row twin. The public response contains aggregates only.
  const body = (await db.query("select prosrc from pg_proc where proname = $1", [factsName])).rows[0].prosrc;
  const window = body.slice(body.indexOf("with shops as"), body.indexOf("), money as") + 1)
    .replaceAll("p_start","$1::timestamptz").replaceAll("p_end","$2::timestamptz")
    .replaceAll("p_as_of","$3::timestamptz").replaceAll("p_scope","$4::uuid[]");
  const amounts = await db.query(window + " select stripe_event_id, amount_cents from legacy_deltas", args);
  const history = fixture.filter(e => e.payment_id === payment.id && Date.parse(e.recorded_at) <= Date.parse(asOf));
  const twin = refundEventAmounts(history);
  const expected = history.filter(e => Date.parse(e.refunded_at) >= Date.parse(start) && Date.parse(e.refunded_at) < Date.parse(end));
  const positive = expected.map(e => twin.get(e.stripe_event_id)).filter(n => n > 0);
  assert.deepEqual(new Map(amounts.rows.map(e => [e.stripe_event_id, Number(e.amount_cents)])),
    new Map(expected.map(e => [e.stripe_event_id, twin.get(e.stripe_event_id)])));
  assert.deepEqual([scoped.shops[0].chargeEventCount, scoped.shops[0].chargeEventCents],
                   [positive.length, positive.reduce((a,b) => a+b,0)]);
  console.log("PASS 1,103 scoped deltas and totals match the legacy twin, including ms ties and late records");
  assert.deepEqual((await facts()).shops, scoped.shops);
  const voided = await w.pay(await w.quote(), "full", 700, {status:"void", session:"cs_void"});
  await checkDay("MM6 due checkout excluded, void retained; dated terminal outcomes", {
    changed_address:1, payer_mismatch:1, unknown_delivery:1, notice_timeout:1, missing_staff_coverage:1, void_checkout_coverage:1,
  });
  await db.query("update public.catering_payments set provider_session_id=null where id=$1", [voided.id]);
  await checkDay("terminal outcomes leave after day; void coverage leaves on clear", {notice_timeout:0, changed_address:0, void_checkout_coverage:0}, tomorrow);

  for (const scope of [[], [w.shop, w.shop], [w.shop,w.other,null]]) {
    assert.deepEqual(new Set((await facts([start,end,asOf,scope])).shops.map(s => s.locationId)),new Set(scope));
  }
  // 0120 requires a shop on a quote. Exercise the nullable reader contract in a
  // rolled-back fixture so the real constraint holds for the rest of the harness.
  await db.exec("begin");
  try {
    await db.exec("alter table public.catering_quotes alter column location_id drop not null");
    const unassigned = await w.pay(await w.quote(null), "full", 1750);
    await db.query(`insert into public.catering_payment_refund_events
      (stripe_event_id, payment_id, refunded_at, cumulative_refunded_cents, recorded_at)
      values ('evt_unassigned', $1, $2, 1750, $2)`, [unassigned.id, start]);
    // Decode the named JSON arguments from loadScopedCateringRefunds into the RPC's SQL types.
    async function shopsForScope(scope) {
      const payload = { p_start: start, p_end: end, p_as_of: asOf, p_scope: scope };
      const { rows } = await asService(db, () => db.query(`
        select public.catering_refund_digest_facts(p_start => p_start, p_end => p_end,
          p_as_of => p_as_of, p_scope => p_scope) as report
        from json_to_record($1::json) as args(p_start timestamptz, p_end timestamptz, p_as_of timestamptz, p_scope uuid[])
      `, [JSON.stringify(payload)]));
      return rows[0].report.shops;
    }
    const assignedShops = await shopsForScope([w.shop, w.other]);
    const allShops = await shopsForScope([w.shop, w.other, null]);
    assert.deepEqual(assignedShops, allShops.filter(s => s.locationId !== null));
    assert.deepEqual(allShops.filter(s => s.locationId === null), [{
      locationId: null, chargeEventCount: 1, chargeEventCents: 1750, approximateDateCount: 0, issues: [],
    }]);
    assert.equal(assignedShops.find(s => s.locationId === w.shop).chargeEventCents, scoped.shops[0].chargeEventCents);
    assert.equal(assignedShops.find(s => s.locationId === w.other).chargeEventCents, 99999);
  } finally {
    await db.exec("rollback");
  }
  console.log("PASS PP4 named JSON all-shop scope includes only its NULL bucket's unassigned refund");
  for (const params of [[end,start,asOf,[]],[start,"2020-11-04T05:00:00Z",asOf,[]],
    [start,end,start,[]],[start,end,"2999-01-01",[]],[start,end,asOf,null],
    [start,end,asOf,["00000000-0000-4000-8000-000000000001"]]]) {
    assert.equal((await facts(params)).result,"refund_digest_invalid_arguments");
  }
  console.log("PASS MM3/MM8 invalid windows, NULL/empty/duplicate/unknown and all-shop scopes");

  const stamp = async (id, at, changed = null) => fx(db,`update public.catering_refund_observed
    set first_seen_at=$2,status_changed_at=$3 where refund_id=$1`,[id,at,changed]);
  const seen = async (id, pay, shop, seq, status, at, decision = "live") => fx(db,`insert into public.catering_refund_notice_occurrences
    (kind,occurrence_key,decision,payment_id,location_id,refund_id,observed_seq,observed_status,observed_at,trigger_at,created_at)
    values ('refund_sighting',$1||'#'||$2::integer,$3,$4,$5,$1,$2,$6,$7,$7,$7)`,[id,seq,decision,pay.id,shop,status,at]);
  const failed = refundOf(empty, 200, {id:"re_failure",status:"failed",created:Date.parse(start)/1000});
  assert.equal((await read(db,empty,{refunds:[failed]})).result,"complete");
  await stamp(failed.id,start);
  await checkDay("MM1 failure on third complete F6 even with notices OFF and no sighting",{failed:1});
  await checkDay("MM2 same failure is absent the next day",{failed:0},tomorrow);
  await noticesSet(db,true);
  assert.equal(await rpc(db,"catering_refund_parts_ready"),true);
  await checkDay("MM1 turn-on baseline does not hide or duplicate an OFF failure",{failed:1});
  await noticesSet(db,false);
  const next = refundOf(empty,200,{id:"re_later",created:Date.parse(start)/1000+60});
  await read(db,empty,{refunds:[failed,next]});
  await stamp(next.id,start);
  await checkDay("D2 same payment later success, same amount, no causal pairing",{failed:0,failed_same_order_success:1});
  const separate = await w.pay(await w.quote(w.other),"full",5000);
  const historyRefunds = [refundOf(separate,300,{id:"re_history",created:Date.parse(start)/1000})];
  await read(db,separate,{refunds:historyRefunds});
  await stamp("re_history",start);
  const atOther = [start,end,asOf,[w.other]];
  await seen("re_history",separate,w.other,1,"succeeded",start);
  await checkDay("poll-only success before charge event",{first_observed_success:1},atOther);
  await seen("re_history",separate,w.other,2,"requires_action","2020-11-01T06:00Z");
  await seen("re_history",separate,w.other,3,"succeeded","2020-11-01T07:00Z");
  await seen("re_history",separate,w.other,4,"succeeded","2020-11-01T08:00Z");
  await checkDay("success/action/success with KK2 repeat counts one recovery",{recovered:1,first_observed_success:0},atOther);
  await read(db,separate,{refunds:[{...historyRefunds[0],status:"failed"}]});
  await stamp("re_history",start,"2020-11-02T06:00Z");
  await checkDay("morning mirror correction suppresses stale success without redating the failure",{check_current_status:1,failed:0,recovered:0},atOther);
  await checkDay("MM1 failure after live success while notices OFF",{failed:1},[...tomorrow.slice(0,3),[w.other]]);
  await seen("re_history",separate,w.other,5,"failed","2020-11-03T08:00Z");
  await checkDay("delayed B2 failure edge cannot repeat B1's dated failure",{failed:0},
    ["2020-11-03T05:00Z","2020-11-04T05:00Z","2020-11-04T12:00Z",[w.other]]);
  for (const [id,shop] of [["re_wrong",w.other],["re_empty",null]]) await seen(id,empty,shop,1,"failed",start);
  await checkDay("MM3 mismatch or empty occurrence counted only under quote shop",{attribution_unproven:2});
  await checkDay("attribution coverage survives into the next day while the mismatch stands",{attribution_unproven:2},tomorrow);
  await checkDay("other shop cannot see mismatched occurrence",{attribution_unproven:0},atOther);
  // A partial F6 mirrors a real retrieved ID. Discovery is dated by first sight, regardless of Stripe creation time.
  const discovery = [refundOf(payment,100,{id:"re_old",created:100}),refundOf(payment,200,{id:"re_new",created:Date.parse(start)/1000})];
  const partial = await read(db,payment,{refunds:discovery,lists:listsOf(discovery,{piTerminal:false})});
  assert.notEqual(partial.result,"complete");
  for (const r of discovery) await stamp(r.id,start);
  await checkDay("partial F6 old and newly created refunds both count as mirror discoveries",{mirror_discovery_succeeded:3,mirror_discovery:0});

  for (const [n,amount] of [[0,200],[1,200],[2,375]]) {
    const pay = await w.pay(await w.quote(w.other),"full",2500);
    const old = refundOf(pay,200,{id:"re_old"+n,status:"failed",created:Date.parse(start)/1000});
    const newer = refundOf(pay,amount,{id:"re_new"+n,created:Date.parse(start)/1000+60});
    await read(db,pay,{refunds:[old,newer]});
    await stamp(old.id,start); await stamp(newer.id,start);
    const before = (await facts(atOther)).shops[0].chargeEventCents;
    await db.query(`insert into public.catering_payment_refund_events
      (stripe_event_id,payment_id,refunded_at,cumulative_refunded_cents,recorded_at) values
      ($1,$2,'2020-10-31T10:00Z',200,$3),($4,$2,$3,$5,$3)`,["evt_fail"+n,pay.id,start,"evt_later"+n,n === 0 ? 200 : 200+amount]);
    const row = await checkDay("MM4 failed then successful refund, cumulative outcome "+n,{failed_same_order_success:n+1},atOther);
    assert.equal(row.chargeEventCents-before,n === 0 ? 0 : amount);
  }
  // A real B2 turn-on records decisions for old and recent refunds in the same batch.
  const baseline = await world(db);
  const quote = await baseline.quote();
  const bp = await baseline.pay(quote,"full",150000);
  const baselineArgs = [start,end,asOf,[baseline.shop]];
  const actor = await baseline.user("owner");
  const baselineIds = Array.from({length:51},(_,i) => refundOf(bp,100,{
    id:"re_baseline"+i, created:i === 50 ? Date.parse(start)/1000 : 100,
  }));
  await read(db,bp,{refunds:baselineIds});
  const request = await fx(db,`insert into public.catering_refund_requests
    (payment_id,quote_id,location_id,client_token,amount_cents,reason_code,trigger_kind,requested_by,status,
     stripe_refund_id,create_armed_at,arm_payment_intent)
    values ($1,$2,$3,gen_random_uuid(),100,'customer_cancelled','panel',$4,'succeeded',$5,$6,$7) returning id`,
    [bp.id,quote,baseline.shop,actor,"re_baseline50",start,bp.pi]);
  await noticesSet(db,true);
  await fx(db,`update public.catering_refund_notice_occurrences set created_at=$2
    where payment_id=$1 and kind='customer_receipt' and decision='baseline'`,[bp.id,start]);
  await checkDay("D4 50 historical baseline decisions grouped, only the recent bound success qualifies",
    {baseline_receipt:1,baseline_receipt_coverage:50},baselineArgs);
  await checkDay("D4 baseline decisions are absent next day",{baseline_receipt:0,baseline_receipt_coverage:0},
    [...tomorrow.slice(0,3),[baseline.shop]]);
  await fx(db,"update public.catering_refund_observed set status='pending' where refund_id=$1",["re_baseline50"]);
  await checkDay("baseline requires success at check",{baseline_receipt:0,baseline_receipt_coverage:51,current_pending:1},baselineArgs);
  // Request standing work follows state, with no dependence on delivery decisions or the day it was reserved.
  const rid = request.rows[0].id;
  await fx(db,"update public.catering_refund_requests set status='pending',stripe_refund_id=null,create_armed_at=null,arm_payment_intent=null where id=$1",[rid]);
  await checkDay("standing reservation unarmed",{reserved_not_sent:1,verification_unresolved:0},baselineArgs);
  await fx(db,"update public.catering_refund_requests set create_armed_at=$2,arm_payment_intent=$3 where id=$1",[rid,start,bp.pi]);
  await checkDay("arm ends reservation and opens verification",{reserved_not_sent:0,verification_unresolved:1},baselineArgs);
  await fx(db,"update public.catering_refund_requests set status='failed',last_error_code='released_no_refund' where id=$1",[rid]);
  await fx(db,"update public.catering_refund_observed set meta_request_id=$1 where refund_id='re_baseline50'",[rid]);
  await checkDay("released_no_refund ends verification, qualifies a named late claim",{verification_unresolved:0,late_after_release:1},baselineArgs);
  await fx(db,"update public.catering_refund_requests set last_error_code='never_sent' where id=$1",[rid]);
  await checkDay("another release code does not qualify a late claim",{late_after_release:0,possible_duplicate:1},baselineArgs);
  await fx(db,"update public.catering_refund_observed set meta_request_id=null,status=null where refund_id='re_baseline50'");
  await checkDay("unknown stays a closed group; cleared claim leaves",{possible_duplicate:0,current_status_unknown:1},baselineArgs);

  await notice("re_owed",bp,baseline.shop,"new",null,"staff_tell_customer");
  await fx(db,"update public.catering_refund_notices set delivery_owed=true,settled_at=null where refund_id='re_owed'");
  await checkDay("owed even after 73h without an offer",{delivery_owed_unoffered:1,notice_timeout:0},baselineArgs);
  await fx(db,"update public.catering_refund_notices set state='possibly_sent',first_offered_at=$1 where refund_id='re_owed'",[start]);
  await noticesSet(db,false);
  await checkDay("prior offer and uncertain delivery persist while notices are off",{delivery_owed_offered:1,possibly_sent:1},baselineArgs);
  await fx(db,"update public.catering_refund_notices set state='accepted',settled_at=$1 where refund_id='re_owed'",[start]);
  await notice("re_stafffail",bp,baseline.shop,"send_failed",null,"staff_tell_customer");
  await notice("re_staffsup",bp,baseline.shop,"suppressed","staff_email_off","staff_tell_customer");
  await notice("re_nocustomer",bp,baseline.shop,"no_recipient",null,"customer_receipt");
  await notice("re_withheld",bp,baseline.shop,"withheld","failure_notified");
  await checkDay("accepted ends uncertain and owed; staff failure, suppression and withheld differentiated",
    {possibly_sent:0,delivery_owed_offered:0,staff_send_failed:1,staff_suppressed:1,withheld_receipt:1,missing_staff_coverage:0},baselineArgs);
  await checkDay("dated delivery failures leave on next day",{staff_send_failed:0,staff_suppressed:0,withheld_receipt:0},
    [...tomorrow.slice(0,3),[baseline.shop]]);

  const horizon = async (kind,seq,status) => (await fx(db,`insert into public.catering_refund_notice_occurrences
    (kind,occurrence_key,decision,payment_id,location_id,refund_id,observed_seq,observed_status,observed_at,trigger_at,created_at)
    values ($1,$2,'live',$3,$4,'re_horizon',$5,$6,$7,$7,$7) returning id`,
    [kind,"re_horizon"+(kind === "recovery_owed" ? "!" : "@")+seq,bp.id,baseline.shop,seq,status,start])).rows[0].id;
  await horizon("recovery_owed",1,"failed");
  const reversal = await horizon("staff_reversal",2,"succeeded");
  const addDestination = (user,state,reason) => fx(db,`insert into public.catering_refund_notices
    (occurrence_id,kind,recipient_key,recipient_user_id,payment_id,refund_id,language,policy_mode,policy_decided_at,state,reason,created_at,settled_at)
    values ($1,'staff_reversal',$2::uuid::text,$2,$3,'re_horizon','en','preview',$4,$5,$6,$4,$4)`,
    [reversal,user,bp.id,start,state,reason]);
  await addDestination(actor,"obsolete","recovered");
  await checkDay("all reversal destinations obsolete with a recovered reason; horizon still open",
    {obsolete_reversal_recovered:1,recovery_owed:1},baselineArgs);
  await addDestination(await baseline.user("owner"),"send_failed",null);
  await checkDay("surviving offer alone cannot close a horizon with a recovered-obsolete destination",
    {obsolete_reversal_recovered:0,recovery_owed:1},baselineArgs);
  await fx(db,"update public.catering_refund_notices set reason='duplicate_destination' where occurrence_id=$1 and state='obsolete'",[reversal]);
  await checkDay("duplicate destination plus surviving send failure closes recovery horizon",{recovery_owed:0},baselineArgs);

  const observed = await world(db);
  const op = await observed.pay(await observed.quote(),"full",6000);
  const opArgs = [start,end,asOf,[observed.shop]];
  await noticesSet(db,true);
  const live = refundOf(op,1000,{id:"re_real_cycle",created:Math.floor(Date.now()/1000)+5});
  for (const status of ["succeeded","requires_action","succeeded"]) {
    await read(db,op,{refunds:[{...live,status}]});
    await rpc(db,"catering_refund_notice_observe",[500]);
  }
  const realEdges = (await db.query(`select observed_seq,observed_status,decision from public.catering_refund_notice_occurrences
    where payment_id=$1 and kind='refund_sighting' order by observed_seq`,[op.id])).rows;
  assert.deepEqual(realEdges.map(e => [e.observed_status,e.decision]),[["succeeded","live"],["requires_action","live"],["succeeded","live"]]);
  // Move only the fixture clock into yesterday. The actual writer chose the decisions, order and kinds.
  await fx(db,`update public.catering_refund_notice_occurrences set observed_at=$2::timestamptz+observed_seq*interval '1 hour'
    where payment_id=$1 and kind='refund_sighting'`,[op.id,start]);
  await checkDay("real F6/B2 live success-action-success counts one recovered ID",{recovered:1,first_observed_success:0},opArgs);
  await fx(db,`update public.catering_refund_notice_occurrences set observed_at=$2::timestamptz + interval '1 second'
    where payment_id=$1 and kind='refund_sighting' and observed_seq=3`,[op.id,asOf]);
  await checkDay("sighting between app cutoff and DB snapshot: suppress yesterday's stale action, no early recovery credit",
    {recovered:0,requires_action:0,check_current_status:1},opArgs);
  await noticesSet(db,false);
  await read(db,op,{refunds:[{...live,status:"pending"}]});
  await read(db,op,{refunds:[live]});
  const countEdges = (await db.query("select count(*)::int n from public.catering_refund_notice_occurrences where payment_id=$1 and kind='refund_sighting'",[op.id])).rows[0].n;
  assert.equal(countEdges,3,"no invented edge for a round trip during OFF");
  await fx(db,"update public.catering_quotes set location_id=$2 where id=(select quote_id from public.catering_payments where id=$1)",[op.id,observed.other]);
  await fx(db,"update public.catering_refund_notice_occurrences set created_at=$2 where payment_id=$1",[op.id,start]);
  assert.ok((await checkDay("quote moved after sighting: coverage follows the new authorized shop",{first_observed_success:0},
    [start,end,asOf,[observed.other]])).issues.find(g=>g.kind==="attribution_unproven").count >= 3);
  await checkDay("old shop receives no facts for the moved quote",{attribution_unproven:0,recovered:0},opArgs);
  // 0120 requires a shop on a quote. Exercise the real NULL scope member
  // (empty today) and the money parity / missing-quote cases on an assigned shop.
  assert.equal((await facts([start,end,asOf,[null]])).shops[0].chargeEventCount,0);
  const late = await observed.pay(await observed.quote(),"full",1000);
  await db.query(`insert into public.catering_payment_refund_events
    (stripe_event_id,payment_id,refunded_at,cumulative_refunded_cents,recorded_at) values
    ('evt_daily',$1,$2,900,$2),('evt_late',$1,'2020-10-30T10:00Z',200,$3::timestamptz+interval '2 seconds')`,[late.id,start,asOf]);
  assert.equal((await facts([start,end,asOf,[observed.shop]])).shops[0].chargeEventCents,900);
  assert.equal((await facts([start,end,"2020-11-02T12:00:03Z",[observed.shop]])).shops[0].chargeEventCents,700);
  assert.equal((await facts([start,end,asOf,[observed.shop]])).shops[0].chargeEventCents,900,"same event cutoff is repeatable");
  await fx(db,"update public.catering_payments set quote_id=gen_random_uuid() where id=$1",[late.id]);
  assert.equal((await facts([start,end,asOf,[observed.shop]])).shops[0].chargeEventCents,0,"orphan quote matches legacy drop");
  assert.equal((await facts()).shops[0].approximateDateCount,1);
  console.log("PASS late historical replay, as-of skew, NULL quote attribution, missing quote and approximate-date provenance");
  const bulk = await world(db);
  const bulkQuote = await bulk.quote();
  await fx(db,`insert into public.catering_payments (quote_id,kind,amount_cents,status) select $1,'full',500,'paid'
    from generate_series(1,2500)`,[bulkQuote]);
  const bulkPay = await bulk.pay(bulkQuote,"full",150000);
  await fx(db,`insert into public.catering_refund_observed
    (refund_id,payment_id,payment_intent_id,amount_cents,currency,status,stripe_created_at,read_started_at,recorded_at,first_seen_at)
    select 're_bulk'||i,$1,$2,100,'usd','succeeded',$3,$3,$3,$3 from generate_series(1,1101) i`,[bulkPay.id,bulkPay.pi,start]);
  await fx(db,`insert into public.catering_refund_notice_occurrences
    (kind,occurrence_key,decision,refund_id,payment_id,location_id,observed_seq,observed_status,observed_at,trigger_at,created_at)
    select 'refund_sighting',refund_id||'#1','live',refund_id,payment_id,$2,1,'succeeded',$3,$3,$3
    from public.catering_refund_observed where payment_id=$1`,[bulkPay.id,bulk.shop,start]);
  await fx(db,`with born as (insert into public.catering_refund_notice_occurrences
    (kind,occurrence_key,decision,refund_id,payment_id,location_id,trigger_at,created_at)
    select 'staff_tell_customer',refund_id,'live',refund_id,payment_id,$2,$3,$3 from public.catering_refund_observed
    where payment_id=$1 returning *)
    insert into public.catering_refund_notices
    (occurrence_id,kind,recipient_key,payment_id,refund_id,language,policy_mode,policy_decided_at,state,created_at)
    select id,kind,'none',payment_id,refund_id,'en','off',$3,'no_recipient',$3 from born`,[bulkPay.id,bulk.shop,start]);
  await db.exec("set statement_timeout='30s'");
  await checkDay("2500 payments, 1101 live sightings and 1101 delivery decisions aggregate without pagination",
    {first_observed_success:1101,missing_staff_coverage:1101},[start,end,asOf,[bulk.shop]]);
  await db.exec("reset statement_timeout");
  await db.exec("begin read only; set local role service_role");
  assert.equal((await facts()).version,2);
  await db.exec("commit");
  for (const role of ["anon","authenticated"]) {
    await db.exec("set role "+role);
    try {
      await assert.rejects(facts(),{code:"42501"});
      await assert.rejects(rpc(db,"catering_refund_b3_ready"),{code:"42501"});
    } finally { await db.exec("reset role"); }
  }
  const catalog = await db.query(`select grantee,routine_name from information_schema.routine_privileges
    where routine_schema='public' and routine_name in ('catering_refund_b3_ready','catering_refund_digest_facts')
      and grantee in ('PUBLIC','anon','authenticated','service_role')`);
  assert.deepEqual(catalog.rows,[{grantee:"service_role",routine_name:factsName}]);
  const factsDDL = (await db.query("select pg_get_functiondef(oid) ddl from pg_proc where proname=$1",[factsName])).rows[0].ddl;
  for (const change of [
    "alter table public.catering_payment_refund_events rename recorded_at to wrong_clock",
    "alter function public.catering_refund_digest_facts(timestamptz,timestamptz,timestamptz,uuid[]) owner to authenticated",
    factsDDL.replace("'charge_events'","'incorrect_source'"),
    "alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_ins",
    "alter function public.catering_refund_claims(uuid) reset search_path",
    "create or replace function public.catering_refund_liveness_interval() returns interval language sql immutable set search_path=pg_catalog,public as $$ select interval '1 minute' $$",
    "grant execute on function public.catering_refund_digest_facts(timestamptz,timestamptz,timestamptz,uuid[]) to authenticated",
    "create or replace function public.catering_refund_b3_ready() returns boolean language sql as $$ select true $$",
  ]) {
    await db.exec("begin");
    try {
      await db.exec(change);
      assert.equal((await facts()).result,"refund_digest_not_installed");
    } finally { await db.exec("rollback"); }
  }
  console.log("PASS MM5 read-only service-role call, both API role refusals, B1/B2/B3 drift refuses by name");
  const hotfix = readFileSync(new URL("../supabase/migrations/0363_catering_refund_sweep_safeupdate.sql", import.meta.url), "utf8");
  await db.exec(hotfix);
  assert.equal(await rpc(db,"catering_refund_b3_ready"),true);
  const beforeDigest = await base0362({ upTo:"0359" });
  try {
    const { M0362 } = await import("./sql-harness-0362-lib.mjs");
    await beforeDigest.exec(hotfix);
    await beforeDigest.exec(M0362);
    await beforeDigest.exec("alter function public.catering_refund_claims(uuid) reset search_path");
    await assert.rejects(beforeDigest.exec(sql), /refund_digest_incompatible_install/);
    await beforeDigest.exec("rollback");
    assert.equal((await beforeDigest.query("select to_regprocedure('public.catering_refund_b3_ready()') as f")).rows[0].f,null);
    await beforeDigest.exec("alter function public.catering_refund_claims(uuid) set search_path=pg_catalog,public");
    await beforeDigest.exec(sql);
    assert.equal(await rpc(beforeDigest,"catering_refund_b3_ready"),true);
  } finally { await beforeDigest.close(); }
  console.log("PASS 0363 before or after 0364 preserves the digest contract");
  console.log("PASS 0364");
} finally {
  await db.close();
}
