-- Migration 0362_catering_refund_notices
-- AUTHORED 2026-11-29 (refund Part B2, CO CC Opus lead, for CC). NOT YET APPLIED -- GATE CC/JUAN: sim first, then prod on Juan's word.
-- APPLIED TO SIM 2026-11-29 UTC (schema_migrations version 20261129231746, name '0362_catering_refund_notices')
-- (fix round 4's file, pinned commit 590a2fd1; the earlier sim versions 20261129090059, 20261129111959, 20261129163200 and 20261129174105 were dropped first)
-- APPLIED TO PROD 2026-11-30 UTC (schema_migrations version 20261130024655, name '0362_catering_refund_notices')
-- NUMBER: 0362 is claimed for refund Part B2 in co-ops-wt/.mig-claims. Apply 0359 first. 0362 and 0363 (hotfix PR #654) are independent in either order.
-- Plan: PLAN-refundB23.md revision 3 (section 2) under CC's build rulings BB0-BB11 (RULINGS-refundB23-build.md) and
--   Juan 2026-11-29 Q1 (no automatic customer email after a refund fails: staff are told) / Q2 (ONE reply-to address for
--   both shops, env CATERING_REFUND_REPLY_TO; unset = no reply-to header). Requirement ids in [brackets].
-- Ships DARK: nothing here sends anything. The app's notices cron runs only with CATERING_REFUNDS=1 AND
--   CATERING_REFUNDS_OBSERVE=1, and decides or sends only after the operator statement
--   `select public.catering_refund_notices_set(true);` (owner only) has been run. Applying this file turns nothing on:
--   notices are recorded OFF and catering_refund_b2_ready() is false until that statement.
--
-- THE ONE RULE [BB-1] [BB10]. B2 never writes a table main reads for its own logic (catering_payments,
--   catering_payment_refund_events, stripe_events, users, cron_route_leases, report_settings, ...) nor a B1 table
--   (catering_refund_observed, catering_refund_payment_state, catering_refund_observation, catering_refund_requests).
--   It writes its own three tables and one named audit_log row (`catering.refund.notices_switch`, the operator
--   statement). The one named exception is the app's pre-send check, which is a full B1 read through B1's unchanged
--   worker path (F5 / F6), exactly as a "Check Stripe" press. No 0359 body is re-emitted.
--
-- WHAT THIS IS.
--   TABLE catering_refund_notice_control      ONE row: notices recorded ON / OFF (the AUTHORITY), on_since, the run
--                                             lease, the last claim, the last finished pass, the last observe.
--   TABLE catering_refund_notice_occurrences  one row per (kind, occurrence key), decided ONCE (`baseline` | `live`);
--                                             never updated, never deleted. B2's own sightings live here
--                                             (`refund_sighting`, one per status B2 OBSERVED, numbered) [BB2].
--   TABLE catering_refund_notices             one DELIVERY per (occurrence, recipient); ONE state machine.
--   Worker (service_role): _observe (B1's sweep, same pass [BB9]), _begin, _decide, _begin_io, _settle, _end,
--   _summary, _inventory. Private (owner): the constants, the classifiers, the resolvers, the fan-out, the scan,
--   the four guards, catering_refund_notices_installed(), catering_refund_notices_set(), catering_refund_b2_ready().
--
-- STATUS (BB8, DR-12 ruled): a receipt is sent ONLY for `succeeded`. `failed` / `canceled` = the final-failure class:
--   the receipt is withheld and staff get `staff_reversal` AT ONCE. `pending`, `requires_action`, null and any status
--   string B2 does not know = WAIT (`held`), inside the dated end (S3: 50 days), which ends it with a staff item.
-- CHANGE DETECTION [BB2] [BB1]: B2 stores the status IT observed for every refund (`refund_sighting`, observed_seq
--   1, 2, ...). A pass that finds the mirror's current status different (null included) from the last one B2 observed
--   records a new sighting; never a timestamp comparison. The staff notice fires on a sighting whose status is
--   failed / canceled, and on a sighting of any non-`succeeded` status after B2 had decided the refund's receipt
--   deliverable (`first_success_seen_at` set): BB1's re-check ("any later sighting of a non-succeeded status after a
--   decided receipt raises the staff notice regardless"). [FX-5] A sighting of `succeeded` for a refund whose receipt
--   is withheld or has an open recovery obligation raises a staff recovery. [KK2] B1 appends recovery_owed at
--   the latest sighting sequence when it first admits a non-success reversal. This replaces inference from the
--   failure delivery state and waiting for a status change. A live scan/observe re-sights current success even
--   when unchanged. Only a later live success reversal with a surviving delivery and no obsolete delivery other
--   than duplicate_destination closes that horizon. A replacement can repeat mail to a reached recipient.
--   no_recipient, suppressed, too_late, timeout, send_failed and delivery_unknown can close it; consult inventory.
--   [GG5] F1 raises the item and withholds the unattempted receipt together. [HH2] S1, D4 and B1/B5 check
--   lifetime recovery_owed or a withheld receipt before scheduling or admitting customer mail, even after closure.
--   THE NARROWED GUARANTEE [BB1] [FX-4]: B2 notifies on every status change it OBSERVES, plus every refund that
--   ends failed or canceled; a transient requires_action / pending that returned to succeeded between two B2 passes may
--   be unseen (the customer's receipt stays true); a non-succeeded status that is back to succeeded before its staff
--   notice is sent is not mailed (the receipt was true); it is counted on the inventory [GG4: from the reason
--   `recovered`, recorded on the delivery at the moment it goes obsolete].
-- PAYER [BB3]: `held` (AA4's "held with a staff item") is the terminal `suppressed` / `recipient_changed`; its staff
--   item (`staff_tell_customer`) is raised AT ONCE: in the SAME transaction as that terminal, by `_begin_io` [GG6] (an
--   OFF committed before `_end` cannot lose it); `_end`'s tells fan-out covers the other YES terminals [FX-6].
--   [KK1] GG6 writes delivery_owed instead of inferring the tell from the suppressed receipt. The first valid ON
--   lease writes first_offered_at once. S7, D8 and B7 use its 72-hour clock only in that same ON period. No
--   leasing pass (cron stopped or CATERING_REFUNDS_OBSERVE unset) means an unoffered tell waits. After a lease,
--   72 hours ON throughout without another leasing pass can end it too_late, including on a maintenance pass.
--   There is no job-watch email. In Admin > Catering refunds > Notices check last pass, oldest due and overdue by
--   an hour. For "Staff notices not sent", inspect the refund panel's staff item and contact the customer.
-- CURRENCY [FX-3]: a customer receipt is sent only in `usd`; any other currency is withheld at decide and again at
--   begin_io (terminal `suppressed` / `currency_unsupported`, a YES row of 2.3b: staff tell the customer).
-- STAFF MAILBOX [FX-2] [GG3]: one occurrence reaches one normalized mailbox once: staff `_decide` FIRST refuses to freeze
--   an address another delivery of the SAME occurrence already froze (`obsolete` / `duplicate_destination`, whatever the
--   switches say), under the payment lock. [GG8] An address is written only by the UPDATE that freezes the decision.
-- PAYER CHANGE = the frozen payer id AND the frozen address
--   fingerprint, both carried from `_begin` into `_decide` and re-checked at every `_begin_io`.
-- DELIVERY MODE [BB4]: report_settings is key / value jsonb (0220:195-211). The mode is `value #>> '{}'` of key
--   `digest_delivery_mode` when it is a JSON string; `live` / `off` as read; anything else, a missing row or a
--   non-string value = `preview` (fail safe). Read in the SAME statement that inserts a delivery row [AA5].
--
-- LOCK ORDER (0359:68-70 extended, ONE order [AA3] [BB5]): B2's control row -> users rows (ascending id) -> payment
--   rows (ascending id) -> the payment's state row -> mirror rows -> request rows -> B2 occurrence rows -> B2 delivery
--   rows. Every B2 WRITE path takes the control row FIRST: FOR SHARE in _decide / _begin_io / _settle; FOR UPDATE in
--   _observe / _begin / _end / catering_refund_notices_set. Then, by path:
--     fan-out (scan, observe, set): explicit FOR KEY SHARE on every users row, then every payment row its inserts
--       reference, each in ONE statement in ascending id, BEFORE the first insert (the FK checks find them held);
--     notices_set(true) [GG1]: the WHOLE baseline payment set FOR KEY SHARE in ONE ascending statement BEFORE its first
--       batch; every batch is held to that set (a batch's own payment lock then waits for nothing);
--     _decide / _begin_io / _settle: ONE payment row FOR NO KEY UPDATE, then the notice row FOR UPDATE [BB6: the
--       receipt's settle, the reversal sentence and the status wording are decided under that ONE payment lock];
--       _begin_io [GG6], when its pre-check sees a receipt's payer moved: the tell's users rows FOR KEY SHARE (ONE
--       ascending statement) BEFORE that payment row, then its inserts after the terminal UPDATE;
--       B1 appends recovery_owed while holding control SHARE and the payment lock; sighting writers hold control UPDATE;
--     _end: the tells fan-out [FX-6] (users, then payments, FOR KEY SHARE as above, before its inserts), then the row
--       leases released; no other users or payment lock.
--   No B2 path takes a lock on a B1 state / mirror / request row (MVCC reads only), and none takes a users or payment
--   lock after an occurrence or delivery lock.
--   EXEMPT from control-first, by name [BB5] [O3-3]: catering_refund_b2_ready(), catering_refund_notices_installed(),
--   _summary, _inventory and every classifier / resolver. They are STABLE, read the control row by MVCC and take no
--   lock: B1's F8 calls F4 -> b2_ready() while it holds payment rows FOR NO KEY UPDATE (0359:1369, :1389).
--   B1 and main never take the control row, so their order is 0359's, unchanged.
-- FIXTURE / PURGE CLEANUP [BB5] [O2-8] [FX-1]: the ONE executable order, as the table owner in ONE transaction:
--   (1) the control row FOR UPDATE FIRST; (2) BEFORE ANY DELETE, the fixture's PARENT rows FOR UPDATE, each in ONE
--   statement in ascending id: its users rows, then its quote rows (0303's attach takes a quote before its payments),
--   then its payment rows (a script that also resets B1's observation row takes it FOR UPDATE right after the payments:
--   B1's F13 / F17 order is observation -> state rows); (3) `alter table ... disable trigger` the two named update
--   guards (B2's tables only) -> delete B2 delivery rows, then occurrence rows, by the fixture's own ids -> enable the
--   triggers -> catering_refund_notices_installed() must be true, else RAISE (nothing is deleted); (4) then B1's rows
--   (mirror, state, requests) and main's rows (payments, quotes, ..., users) by id. Holding the parents first is what
--   makes the child-first deletes safe: B1's F5 / F6 (payment NKU -> state -> mirror) and F8 (users SH -> payments NKU)
--   wait for the cleanup at their FIRST lock instead of meeting it in the middle (sim: refund-0362-lock-check L18-L20).
--   A purge migration also asserts its counts against a literal manifest. Never in app code.
-- ROW-COUNT LAW: every conditional write reads its row count. TIME: clock_timestamp(), never now().
-- THE ONE LEASE EXCEPTION [Opus F5] [GLM p4 F2 F3 F6]: _settle requires p_claim = lease_claim but NOT lease_until > now: it
--   only RECORDS a provider answer to a call already admitted (never lose a true answer because the 15 s wait ran past
--   a lease); it decides nothing new, so it neither re-reads the refund status (BB6's re-read is begin_io's, under the
--   same payment lock) nor checks installed() (an answer is recorded even on a drifted install; nothing is sent).
-- LOCKS THIS FILE TAKES: its three foreign keys on main's tables take SHARE ROW EXCLUSIVE on catering_payments (two)
--   and users (one) for the instant of the DDL, as 0359's did. No B1 table is locked or altered.
-- PRE-FLIGHT (refuses by name, changes nothing): already applied; 0359 missing; 0359 / 0358 bodies 0362 relies on not
--   their files' (both fingerprints); a dependency column or the report_settings key missing (information_schema,
--   BB11); a function of B2's names already present.
-- PROOF: scripts/sql-harness-0362.mjs (PGlite, the REAL 0357 -> 0358 -> 0359 -> this file), CI-pinned by
--   tests/catering-refund-0362-migration.test.ts. Two- and three-session proof: scripts/sim/refund-0362-lock-check.mjs
--   (sim only). B1's proofs on this schema: scripts/sql-harness-0359.mjs --stage 0362,
--   scripts/sim/refund-0359-lock-check.mjs --stage 0362.
-- ROLLBACK. While B2's tables hold no row: a NEW reviewed migration that drops this file's functions and tables. After
--   notices ran: notices OFF (the operator statement) + revert the PR; the schema stays, nothing reads it.
begin;

-- ── Pre-flight ──────────────────────────────────────────────────────────────────────────────────────────
do $$
declare
  t text;
  fp record;
  v_house text;
  v_exact text;
  v_def text;
begin
  if to_regclass('public.catering_refund_notice_control') is not null then
    raise exception '0362: already applied';
  end if;
  foreach t in array array['catering_refund_notice_occurrences', 'catering_refund_notices'] loop
    if to_regclass('public.' || t) is not null then raise exception '0362: public.% already exists', t; end if;
  end loop;
  foreach t in array array['catering_refund_observed', 'catering_refund_payment_state', 'catering_refund_observation',
                           'catering_refund_requests', 'catering_payments', 'catering_quotes', 'catering_customers',
                           'catering_pipeline', 'users', 'user_locations', 'locations', 'report_settings', 'audit_log'] loop
    if to_regclass('public.' || t) is null then raise exception '0362: public.% is missing (0359 must be applied first)', t; end if;
  end loop;
  -- Dependency columns, read from the live schema [BB11].
  -- [FX-15] EVERY relation and column a 0362 body names (reconciled against the bodies by the harness group
  -- `fx15_preflight_lists_every_dependency_column`): a missing one refuses here, never at a worker's first call.
  for fp in select * from (values
      ('catering_payments', 'id'), ('catering_payments', 'customer_id'), ('catering_payments', 'quote_id'), ('catering_payments', 'status'),
      ('catering_payments', 'provider'), ('catering_payments', 'provider_ref'),
      ('catering_quotes', 'id'), ('catering_quotes', 'customer_id'), ('catering_quotes', 'root_id'), ('catering_quotes', 'pipeline_id'),
      ('catering_quotes', 'location_id'), ('catering_quotes', 'superseded_at'), ('catering_quotes', 'event_date'),
      ('catering_customers', 'id'), ('catering_customers', 'email'), ('catering_customers', 'contact_person'), ('catering_customers', 'active'),
      ('catering_pipeline', 'id'), ('catering_pipeline', 'assigned_to'), ('catering_pipeline', 'contact_name'),
      ('users', 'id'), ('users', 'email'), ('users', 'language'), ('users', 'role'), ('users', 'active'), ('users', 'created_at'), ('users', 'name'),
      ('user_locations', 'user_id'), ('user_locations', 'location_id'), ('user_locations', 'active'),
      ('locations', 'id'), ('locations', 'code'), ('locations', 'name'),
      ('report_settings', 'key'), ('report_settings', 'value'),
      ('audit_log', 'actor_id'), ('audit_log', 'actor_role'), ('audit_log', 'action'), ('audit_log', 'resource_table'),
      ('audit_log', 'resource_id'), ('audit_log', 'metadata'), ('audit_log', 'destructive'),
      ('catering_refund_observation', 'id'),
      ('catering_refund_observed', 'refund_id'), ('catering_refund_observed', 'payment_id'), ('catering_refund_observed', 'status'),
      ('catering_refund_observed', 'first_seen_at'), ('catering_refund_observed', 'status_changed_at'),
      ('catering_refund_observed', 'stripe_created_at'), ('catering_refund_observed', 'read_started_at'),
      ('catering_refund_observed', 'meta_request_id'), ('catering_refund_observed', 'request_id'),
      ('catering_refund_observed', 'amount_cents'), ('catering_refund_observed', 'currency'),
      ('catering_refund_payment_state', 'payment_id'), ('catering_refund_payment_state', 'last_complete_read_token'),
      ('catering_refund_payment_state', 'last_complete_read_started_at'), ('catering_refund_payment_state', 'last_complete_read_recorded_at'),
      ('catering_refund_payment_state', 'open_read_id'), ('catering_refund_payment_state', 'open_read_started_at'),
      ('catering_refund_payment_state', 'payment_intent_id'), ('catering_refund_payment_state', 'credential_fp'),
      ('catering_refund_payment_state', 'account_slot'), ('catering_refund_payment_state', 'livemode'),
      ('catering_refund_requests', 'id'), ('catering_refund_requests', 'payment_id'), ('catering_refund_requests', 'location_id'),
      ('catering_refund_requests', 'status'), ('catering_refund_requests', 'amount_cents'), ('catering_refund_requests', 'reason_code'),
      ('catering_refund_requests', 'requested_by'), ('catering_refund_requests', 'stripe_refund_id'),
      ('catering_refund_requests', 'last_error_code'), ('catering_refund_requests', 'create_armed_at'),
      ('catering_refund_requests', 'resolved_at'), ('catering_refund_requests', 'resolved_by'),
      ('catering_refund_requests', 'arm_credential_fp'), ('catering_refund_requests', 'arm_account_slot'),
      ('catering_refund_requests', 'arm_livemode')) as x(tbl, col) loop
    if not exists (select 1 from information_schema.columns c where c.table_schema = 'public'
                    and c.table_name = fp.tbl and c.column_name = fp.col) then
      raise exception '0362: public.%.% is missing', fp.tbl, fp.col;
    end if;
  end loop;
  -- report_settings is key / value [BB4]: the value is jsonb and the key's CHECK admits the delivery mode's key.
  if (select c.data_type from information_schema.columns c where c.table_schema = 'public'
        and c.table_name = 'report_settings' and c.column_name = 'value') is distinct from 'jsonb' then
    raise exception '0362: public.report_settings.value is not jsonb';
  end if;
  select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
   where c.conrelid = 'public.report_settings'::regclass and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%digest_delivery_mode%';
  if v_def is null then raise exception '0362: public.report_settings has no CHECK admitting the key digest_delivery_mode'; end if;
  -- The bodies 0362 relies on are their files' (both fingerprints, 0358's convention).
  for fp in select * from (values
      ('catering_refund_payment_figures(uuid)', '4831e851e7f0acf83b80c990c8dde835', 'ae2936d78dca2f12e1397150c47a1ff7', '0359 F3'),
      ('catering_refund_parts_ready()', '0edb212f13b55682760e22a713472df0', '62dde706c632ab1ab7c61e3624c2d747', '0359 F4'),
      ('catering_refund_claims(uuid)', '9c132a5279ec69a095998de064c0661c', '320ac2db1f00d1c4f5c0689126e2b55a', '0359 claims'),
      ('catering_refund_record_read(uuid, uuid, text, jsonb, jsonb, jsonb)', '7669442214ad1fb6e601957557354002', 'cb6eb4ef3cbded9ee8755b461d571fc0', '0359 F6'),
      ('catering_refund_read_begin(uuid)', '975689c326c085307abb298936c32881', 'e7208e60ddff0e7593305cc61ded0524', '0359 F5'),
      ('catering_refund_requests_guard()', 'd8a3a4d9d1d401f19b7dd6fcf58bc7ee', '5ffea50368b69f2fa3288e18e572d9b7', '0359 F1'),
      ('catering_refund_fresh_interval()', '4c7612cbc4937b93f9f988d425829759', '1b49e188e3315e0fa02b86a785800d9e', '0359'),
      ('catering_refund_read_max_age()', 'a8fd24e8fe30f72a88c1ee4ca75c6b92', '51186a1816f4909cddaf038ca0d5aeab', '0359'),
      ('catering_refund_actor_ok(uuid, uuid)', '4076029ec89d7b777af23ff3d8fcbdee', 'd78c4f8d7e4aa13351cde97c7541b884', '0358')
    ) as x(sig, house, exact, src) loop
    if to_regprocedure('public.' || fp.sig) is null then
      raise exception '0362: function public.% is missing (% must be applied first)', fp.sig, fp.src;
    end if;
    select md5(regexp_replace(p.prosrc, '[^\x21-\x7E]+', '', 'g')),
           md5(btrim(regexp_replace(p.prosrc, '\s*[\r\n]+\s*', E'\n', 'g'), E' \t\r\n'))
      into v_house, v_exact from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure;
    if v_house is distinct from fp.house or v_exact is distinct from fp.exact then
      raise exception '0362: the live body of public.% (md5 %, exact %) is not its % definition -- a later definer exists. Refusing.',
        fp.sig, v_house, v_exact, fp.src;
    end if;
  end loop;
  select string_agg(p.proname, ', ' order by p.proname) into v_def from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and (p.proname like 'catering\_refund\_notice%' or p.proname = 'catering_refund_b2_ready');
  if v_def is not null then raise exception '0362: functions of B2''s names already exist (%). Refusing.', v_def; end if;

  -- What stands on main's and B1's tables BEFORE this file, for the comparison at the end [BB-1].
  perform set_config('catering_refund_0362.before', (
    select md5(coalesce(string_agg(x.e, '|' order by x.e), '')) from (
      select 'T:' || tg.tgrelid::regclass::text || ':' || tg.tgname || ':' || tg.tgtype::text || ':' || tg.tgfoid::regproc::text
             || ':' || tg.tgenabled::text as e
        from pg_trigger tg
       where tg.tgrelid in ('public.catering_payments'::regclass, 'public.users'::regclass, 'public.report_settings'::regclass,
                            'public.catering_refund_observed'::regclass, 'public.catering_refund_payment_state'::regclass,
                            'public.catering_refund_observation'::regclass, 'public.catering_refund_requests'::regclass)
         and not tg.tgisinternal
      union all
      select 'I:' || pg_get_indexdef(i.indexrelid) from pg_index i
       where i.indrelid in ('public.catering_payments'::regclass, 'public.users'::regclass, 'public.report_settings'::regclass,
                            'public.catering_refund_observed'::regclass, 'public.catering_refund_payment_state'::regclass,
                            'public.catering_refund_observation'::regclass, 'public.catering_refund_requests'::regclass)
      union all
      select 'C:' || c.conrelid::regclass::text || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) from pg_constraint c
       where c.conrelid in ('public.catering_payments'::regclass, 'public.users'::regclass, 'public.report_settings'::regclass,
                            'public.catering_refund_observed'::regclass, 'public.catering_refund_payment_state'::regclass,
                            'public.catering_refund_observation'::regclass, 'public.catering_refund_requests'::regclass)) x), true);
  perform set_config('catering_refund_0362.before_internal', (
    select coalesce(string_agg(tg.oid::text, ',' order by tg.oid), '') from pg_trigger tg
     where tg.tgrelid in ('public.catering_payments'::regclass, 'public.users'::regclass) and tg.tgisinternal), true);
end $$;

-- ── Tables ──────────────────────────────────────────────────────────────────────────────────────────────
create table public.catering_refund_notice_control (
  id                  boolean primary key default true check (id),
  notices_on          boolean not null default false,
  transitions         bigint not null default 0 check (transitions >= 0),
  on_since            timestamptz,
  transitioned_at     timestamptz,
  lease_until         timestamptz,
  last_claim_at       timestamptz,
  last_claim_id       uuid,
  last_pass_ended_at  timestamptz,
  last_pass_counts    jsonb,
  last_observe_at     timestamptz,
  last_observe_counts jsonb,
  off_settled_counts  jsonb not null default '{}'::jsonb,
  constraint catering_refund_notice_control_on_since check (not notices_on or on_since is not null)
);
insert into public.catering_refund_notice_control (id) values (true);

create table public.catering_refund_notice_occurrences (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null,
  occurrence_key  text not null,
  decision        text not null,
  refund_id       text,
  request_id      uuid,
  payment_id      uuid not null,
  location_id     uuid,
  claim_kind      text,
  observed_seq    integer,
  observed_status text,
  observed_at     timestamptz,
  trigger_at      timestamptz not null,
  created_at      timestamptz not null default clock_timestamp(),
  constraint catering_refund_notice_occurrences_once unique (kind, occurrence_key),
  constraint catering_refund_notice_occurrences_payment_fk foreign key (payment_id) references public.catering_payments(id),
  constraint catering_refund_notice_occurrences_kind check (kind in (
    'customer_receipt', 'staff_unconfirmed', 'staff_credential_held', 'staff_released', 'staff_attached',
    'staff_dashboard_refund', 'staff_unmatched_refund', 'staff_late_after_release', 'staff_reversal',
    'staff_tell_customer', 'refund_sighting', 'recovery_owed', 'customer_reversal')),
  constraint catering_refund_notice_occurrences_decision check (decision in ('baseline', 'live')),
  constraint catering_refund_notice_occurrences_refund_id check (refund_id is null or refund_id ~ '^(re|pyr)_[A-Za-z0-9_]{1,250}$'),
  constraint catering_refund_notice_occurrences_key check (case
    when kind in ('staff_unconfirmed', 'staff_credential_held', 'staff_released', 'staff_attached')
      then request_id is not null and refund_id is null and occurrence_key = request_id::text
    when kind = 'recovery_owed'
      then refund_id is not null and observed_seq is not null and observed_seq >= 1 and occurrence_key = refund_id || '!' || observed_seq::text
    when kind = 'refund_sighting'
      then refund_id is not null and observed_seq >= 1 and occurrence_key = refund_id || '#' || observed_seq::text
    when kind = 'staff_reversal'
      then refund_id is not null and observed_seq >= 1 and occurrence_key = refund_id || '@' || observed_seq::text
    else refund_id is not null and occurrence_key = refund_id end),
  constraint catering_refund_notice_occurrences_observed check (
    (kind in ('refund_sighting', 'staff_reversal', 'recovery_owed')) = (observed_seq is not null and observed_at is not null)
    and (kind in ('refund_sighting', 'staff_reversal', 'recovery_owed') or observed_status is null)
    and (observed_status is null or length(observed_status) <= 40))
);
create index catering_refund_notice_occurrences_payment on public.catering_refund_notice_occurrences (payment_id);
create index catering_refund_notice_occurrences_sighting on public.catering_refund_notice_occurrences (refund_id, observed_seq)
  where kind = 'refund_sighting';

create index catering_refund_notice_occurrences_recovery on public.catering_refund_notice_occurrences (refund_id, observed_seq)
  where kind in ('recovery_owed', 'staff_reversal');

create table public.catering_refund_notices (
  id                    uuid primary key default gen_random_uuid(),
  occurrence_id         uuid not null,
  kind                  text not null,
  recipient_key         text not null,
  payment_id            uuid not null,
  refund_id             text,
  request_id            uuid,
  recipient_user_id     uuid,
  language              text not null,
  policy_mode           text not null,
  policy_decided_at     timestamptz not null,
  state                 text not null,
  reason                text,
  recipient_address     text,
  recipient_fp          text,
  allowlist_outcome     text,
  payer_customer_id     uuid,
  recipient_decided_at  timestamptz,
  amount_cents          bigint,
  currency              text,
  first_success_seen_at timestamptz,
  send_not_before       timestamptz,
  evaluations           integer not null default 0 check (evaluations >= 0),
  first_evaluated_at    timestamptz,
  last_evaluated_at     timestamptz,
  last_evaluation_claim uuid,
  lease_claim           uuid,
  lease_until           timestamptz,
  idempotency_key       text,
  envelope              jsonb,
  envelope_fp           text,
  sent_to               text,
  sent_from             text,
  sent_reply_to         text,
  provider_fp           text,
  sentence_key          text,
  first_io_at           timestamptz,
  io_cutoff_at          timestamptz,
  attempts              integer not null default 0 check (attempts >= 0),
  provider_message_id   text,
  last_error_code       text,
  created_at            timestamptz not null default clock_timestamp(),
  settled_at            timestamptz,
  delivery_owed         boolean not null default false,
  first_offered_at      timestamptz,
  constraint catering_refund_notices_delivery_owed check (
    (not delivery_owed or kind = 'staff_tell_customer') and (first_offered_at is null or delivery_owed)),
  constraint catering_refund_notices_once unique (occurrence_id, recipient_key),
  constraint catering_refund_notices_occurrence_fk foreign key (occurrence_id) references public.catering_refund_notice_occurrences(id),
  constraint catering_refund_notices_payment_fk foreign key (payment_id) references public.catering_payments(id),
  constraint catering_refund_notices_user_fk foreign key (recipient_user_id) references public.users(id),
  constraint catering_refund_notices_kind check (kind in (
    'customer_receipt', 'staff_unconfirmed', 'staff_credential_held', 'staff_released', 'staff_attached',
    'staff_dashboard_refund', 'staff_unmatched_refund', 'staff_late_after_release', 'staff_reversal',
    'staff_tell_customer', 'customer_reversal')),
  constraint catering_refund_notices_recipient check (case
    when kind in ('customer_receipt', 'customer_reversal') then recipient_key = 'customer' and recipient_user_id is null
    else (recipient_key = 'none' and recipient_user_id is null) or (recipient_key = recipient_user_id::text) end),
  constraint catering_refund_notices_language check (language in ('en', 'es', 'en+es')),
  constraint catering_refund_notices_policy check (policy_mode in ('live', 'preview', 'off')),
  constraint catering_refund_notices_state check (state in (
    'new', 'held', 'scheduled', 'deferred', 'possibly_sent',
    'accepted', 'suppressed', 'withheld', 'obsolete', 'no_recipient', 'timeout', 'too_late', 'send_failed', 'delivery_unknown')),
  constraint catering_refund_notices_reason check (case state
    when 'suppressed' then reason in ('email_off', 'allowlist_closed', 'not_allowlisted', 'portal_allowlist', 'staff_email_off',
      'no_payer', 'payer_mismatch', 'shop_mismatch', 'no_live_revision', 'no_address', 'customer_inactive',
      'recipient_changed', 'refund_changed', 'payment_ineligible', 'recipient_unauthorized', 'currency_unsupported')
    when 'withheld' then reason in ('refund_failed', 'refund_canceled', 'failure_notified')
    when 'obsolete' then reason is null or reason in ('duplicate_destination', 'recovered')
    when 'timeout' then reason in ('evaluation_timeout', 'held_too_long')
    when 'delivery_unknown' then reason in ('cutoff_reached', 'withdrawn_after_attempt', 'provider_context_changed',
      'envelope_changed', 'key_conflict')
    else reason is null end),
  constraint catering_refund_notices_fp check (recipient_fp is null or recipient_fp ~ '^[0-9a-f]{32}$'),
  constraint catering_refund_notices_address check (recipient_address is null
    or (recipient_address = lower(btrim(recipient_address)) and length(recipient_address) <= 254)),
  constraint catering_refund_notices_currency check (currency is null or currency ~ '^[a-z]{3}$'),
  constraint catering_refund_notices_provider_fp check (provider_fp is null or provider_fp ~ '^[0-9a-f]{16}$'),
  constraint catering_refund_notices_envelope_fp check (envelope_fp is null or envelope_fp ~ '^[0-9a-f]{64}$'),
  constraint catering_refund_notices_error_code check (last_error_code is null or last_error_code ~ '^[a-z0-9_]{1,60}$'),
  constraint catering_refund_notices_admission_whole check (
    num_nulls(idempotency_key, envelope, envelope_fp, sent_to, sent_from, provider_fp, first_io_at, io_cutoff_at) in (0, 8)
    and (first_io_at is not null) = (attempts > 0))
);
create index catering_refund_notices_due on public.catering_refund_notices (state, send_not_before)
  where state in ('new', 'held', 'scheduled', 'deferred', 'possibly_sent');
create index catering_refund_notices_payment on public.catering_refund_notices (payment_id);
create index catering_refund_notices_refund on public.catering_refund_notices (refund_id);
create index catering_refund_notices_request on public.catering_refund_notices (request_id);
create index catering_refund_notices_lease on public.catering_refund_notices (lease_claim);

-- ── RLS: deny-all with the four explicit denials; no privilege for any API role ─────────────────────────
do $$ declare t text; begin
  foreach t in array array['catering_refund_notice_control', 'catering_refund_notice_occurrences', 'catering_refund_notices'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select using (false)', t || '_no_user_select', t);
    execute format('create policy %I on public.%I for insert with check (false)', t || '_no_user_insert', t);
    execute format('create policy %I on public.%I for update using (false)', t || '_no_user_update', t);
    execute format('create policy %I on public.%I for delete using (false)', t || '_no_user_delete', t);
    execute format('revoke all on table public.%I from public, anon, authenticated, service_role', t);
  end loop;
end $$;

-- ── Constants (immutable; owner only) ───────────────────────────────────────────────────────────────────
create function public.catering_refund_notice_hold() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '30 minutes' $$;
create function public.catering_refund_notice_margin() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '60 seconds' $$;
create function public.catering_refund_notice_io_cutoff() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '23 hours' $$;
create function public.catering_refund_notice_too_late() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '72 hours' $$;
create function public.catering_refund_notice_unconfirmed_after() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '15 minutes' $$;
create function public.catering_refund_notice_claim_wait() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '24 hours' $$;
create function public.catering_refund_notice_held_max() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '50 days' $$;
create function public.catering_refund_notice_timeout_age() returns interval
language sql immutable set search_path = pg_catalog, public as $$ select interval '24 hours' $$;
create function public.catering_refund_notice_timeout_evaluations() returns integer
language sql immutable set search_path = pg_catalog, public as $$ select 6 $$;
-- [FX-12] the turn-on baseline's batch: notices_set(true) loops in batches of this size until NOTHING is left over.
create function public.catering_refund_notice_baseline_batch() returns integer
language sql immutable set search_path = pg_catalog, public as $$ select 5000 $$;
-- [Y9] Juan Q1 (2026-11-29): NO automatic customer email after a refund fails. The ONE switchable point of the
-- reserved `customer_reversal` path: a YES is ONE re-emit of this body (installed() checks its signature, owner and
-- mode, never its body).
create function public.catering_refund_notice_reversal_mail() returns boolean
language sql immutable set search_path = pg_catalog, public as $$ select false $$;

-- ── Classifiers (immutable / stable; owner only) ────────────────────────────────────────────────────────
-- Table S [BB8]: succeeded -> success; failed / canceled -> final_failure; pending, requires_action, null and any
-- other string -> waiting.
create function public.catering_refund_notice_status_class(p_status text) returns text
language sql immutable set search_path = pg_catalog, public as $$
  select case when p_status = 'succeeded' then 'success'
              when p_status in ('failed', 'canceled') then 'final_failure'
              else 'waiting' end
$$;
-- The word a staff notice uses for a status (closed list; a raw unknown value is never printed).
create function public.catering_refund_notice_status_word(p_status text) returns text
language sql immutable set search_path = pg_catalog, public as $$
  select case when p_status = 'succeeded' then 'succeeded'
              when p_status = 'failed' then 'failed'
              when p_status = 'canceled' then 'canceled'
              when p_status = 'requires_action' then 'needs_action'
              when p_status is null or p_status = 'pending' then 'processing'
              else 'unknown' end
$$;
-- An address B2 may send to: trimmed, lower-cased, one @, no space or separator, at most 254 characters; else null.
-- [HH3] The customer ALLOWLIST (env, judged in TypeScript by refundAllowlistValid) accepts an entry only when it is `*`
-- or plain ASCII AND this function accepts it; in SQL terms `octet_length(t) = char_length(t) and
-- catering_refund_notice_address(t) is not null` (UTF-8: ASCII iff bytes = characters). On ASCII, ICU and C agree on
-- lower() (one code point each) and on [:space:] / [:cntrl:], so the two sides answer alike on every token. Recipient
-- addresses are validated by this function alone, unchanged.
create function public.catering_refund_notice_address(p_email text) returns text
language sql immutable set search_path = pg_catalog, public as $$
  select case when v ~ '^[^[:space:][:cntrl:]@<>,;"()]+@[^[:space:][:cntrl:]@<>,;"()]+\.[^[:space:][:cntrl:]@<>,;"()]+$' and length(v) <= 254 then v end
    from (select lower(btrim(coalesce(p_email, ''))) as v) x
$$;
-- The change detector of an address [DR-4] [O3-12]: md5 over EXACTLY the normalized string that is frozen.
create function public.catering_refund_notice_fp(p_address text) returns text
language sql immutable set search_path = pg_catalog, public as $$
  select case when p_address is not null then md5('co-ops:refund-notice:v1' || chr(10) || p_address) end
$$;
-- The house delivery switch [BB4] [AA5]: `live` / `off` as read; anything else = `preview`.
create function public.catering_refund_notice_mode() returns text
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((select case s.value #>> '{}' when 'live' then 'live' when 'off' then 'off' else 'preview' end
                     from public.report_settings s
                    where s.key = 'digest_delivery_mode' and jsonb_typeof(s.value) = 'string'), 'preview')
$$;

-- ── Resolvers (stable, MVCC reads, no lock; owner only) ─────────────────────────────────────────────────
-- [B2-6] [Y4] 0358's catering_refund_actor_ok (0358:113-125) WITHOUT `for share` (B2 takes no users lock). Pinned as a
-- text twin (tests/catering-refund-0362-staff-predicate.test.ts): a later definer of 0358's rule re-emits this too.
create function public.catering_refund_notice_staff_ok(p_actor_id uuid, p_shop_id uuid) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare v_role text;
begin
  select u.role into v_role from public.users u where u.id = p_actor_id and u.active;
  if v_role is null then return false; end if;
  if v_role in ('owner', 'cgs') then return true; end if;
  if v_role in ('moo', 'catering_mgr', 'gm', 'agm') and p_shop_id is not null and exists (
       select 1 from public.user_locations m where m.user_id = p_actor_id and m.location_id = p_shop_id and m.active) then
    return true;
  end if;
  return false;
end $$;

-- [B2-8] The payer on the CURRENT live revision. o_outcome: ok | no_payer | no_live_revision | shop_mismatch |
-- payer_mismatch | customer_inactive | no_address. The address is never logged, audited or returned by a read model.
create function public.catering_refund_notice_customer(p_payment_id uuid,
  out o_outcome text, out o_customer_id uuid, out o_address text, out o_fp text, out o_greeting text,
  out o_live_quote_id uuid, out o_shop_id uuid, out o_event_date date)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_pay record;
  v_q record;
  v_root uuid;
  v_live record;
  v_lives integer := 0;
  c record;
begin
  o_outcome := 'no_payer';
  select p.customer_id, p.quote_id into v_pay from public.catering_payments p where p.id = p_payment_id;
  if not found then return; end if;
  select q.id, q.root_id, q.customer_id, q.location_id into v_q from public.catering_quotes q where q.id = v_pay.quote_id;
  if v_q.id is not null then
    select count(*) into v_lives from public.catering_quotes q
     where coalesce(q.root_id, q.id) = coalesce(v_q.root_id, v_q.id) and q.superseded_at is null;
    select q.id, q.customer_id, q.location_id, q.event_date into v_live from public.catering_quotes q
     where coalesce(q.root_id, q.id) = coalesce(v_q.root_id, v_q.id) and q.superseded_at is null order by q.id limit 1;
    select q.customer_id into v_root from public.catering_quotes q where q.id = coalesce(v_q.root_id, v_q.id);
    o_live_quote_id := v_live.id;
    o_shop_id := v_q.location_id;
    o_event_date := v_live.event_date;
  end if;
  if v_pay.customer_id is null then o_outcome := 'no_payer'; return; end if;
  o_customer_id := v_pay.customer_id;
  if v_q.id is null or v_live.id is null or v_lives <> 1 then o_outcome := 'no_live_revision'; return; end if;
  if v_live.location_id is distinct from v_q.location_id then o_outcome := 'shop_mismatch'; return; end if;
  if (v_q.customer_id is not null and v_q.customer_id <> v_pay.customer_id)
     or (v_root is not null and v_root <> v_pay.customer_id)
     or (v_live.customer_id is not null and v_live.customer_id <> v_pay.customer_id) then
    o_outcome := 'payer_mismatch'; return;
  end if;
  select x.active, x.email, x.contact_person into c from public.catering_customers x where x.id = v_pay.customer_id;
  if not found then o_outcome := 'no_payer'; return; end if;
  -- [DR-11] [O2-14] `active` is nullable; only TRUE is active.
  if c.active is not true then o_outcome := 'customer_inactive'; return; end if;
  o_address := public.catering_refund_notice_address(c.email);
  if o_address is null then o_outcome := 'no_address'; return; end if;
  o_fp := public.catering_refund_notice_fp(o_address);
  o_greeting := nullif(split_part(btrim(coalesce(c.contact_person, '')), ' ', 1), '');
  o_outcome := 'ok';
end $$;

-- [AA7] Table 2.6a: the ONE recipient table (twin-pinned with REFUND_NOTICE_RECIPIENT_ROWS in refund-notices-shared.ts).
-- Issuer = the request's requested_by when staff_ok at that request's shop with a deliverable address; contact = the
-- LIVE revision's pipeline lead's assigned_to when staff_ok at the payment quote's shop with an address, else the
-- oldest active catering_mgr with an active membership there and an address. Dedup by user id, then by address.
create function public.catering_refund_notice_recipient_row(p_kind text) returns text
language sql immutable set search_path = pg_catalog, public as $$
  select case
    when p_kind in ('customer_receipt', 'customer_reversal') then 'C'
    when p_kind in ('staff_unconfirmed', 'staff_credential_held', 'staff_released', 'staff_attached') then 'Q'
    when p_kind = 'staff_dashboard_refund' then 'D'
    when p_kind = 'staff_unmatched_refund' then 'U'
    when p_kind = 'staff_late_after_release' then 'L'
    when p_kind in ('staff_reversal', 'staff_tell_customer') then 'R' end
$$;

create function public.catering_refund_notice_staff(p_payment_id uuid, p_kind text, p_refund_id text, p_request_id uuid)
returns table (o_user_id uuid, o_address text, o_language text)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_row text := public.catering_refund_notice_recipient_row(p_kind);
  v_shop uuid;
  v_pipeline uuid;
  v_contact uuid;
  v_issuer_request uuid;
begin
  if v_row is null or v_row = 'C' then return; end if;
  select q.location_id, l.pipeline_id into v_shop, v_pipeline
    from public.catering_payments p
    join public.catering_quotes q on q.id = p.quote_id
    left join public.catering_quotes l on coalesce(l.root_id, l.id) = coalesce(q.root_id, q.id) and l.superseded_at is null
   where p.id = p_payment_id
   order by l.id limit 1;
  if v_row = 'Q' then
    v_issuer_request := p_request_id;
  elsif v_row in ('U', 'L') then
    -- the NAMED request: the refund's metadata names it AND it is this payment's (a `foreign` refund has none)
    select r.id into v_issuer_request from public.catering_refund_observed o
      join public.catering_refund_requests r on r.id = o.meta_request_id and r.payment_id = p_payment_id
     where o.refund_id = p_refund_id;
  elsif v_row = 'R' then
    -- the BOUND request (linked, or holding the refund id), else the named request, else nobody (Dashboard, foreign)
    select coalesce(o.request_id,
                    (select r.id from public.catering_refund_requests r where r.stripe_refund_id = o.refund_id order by r.id limit 1),
                    (select r.id from public.catering_refund_requests r where r.id = o.meta_request_id and r.payment_id = p_payment_id))
      into v_issuer_request from public.catering_refund_observed o where o.refund_id = p_refund_id;
  end if;
  select pl.assigned_to into v_contact from public.catering_pipeline pl where pl.id = v_pipeline;
  if v_contact is null or not public.catering_refund_notice_staff_ok(v_contact, v_shop)
     or public.catering_refund_notice_address((select u.email from public.users u where u.id = v_contact)) is null then
    select u.id into v_contact from public.users u
      join public.user_locations m on m.user_id = u.id and m.location_id = v_shop and m.active
     where u.active is true and u.role = 'catering_mgr' and public.catering_refund_notice_address(u.email) is not null
     order by u.created_at nulls last, u.id limit 1;
  end if;
  return query
    with c(uid, ord) as (
      select r.requested_by, 1 from public.catering_refund_requests r
       where v_row in ('Q', 'U', 'L', 'R') and r.id = v_issuer_request
         and public.catering_refund_notice_staff_ok(r.requested_by, r.location_id)
      union all
      select v_contact, 2 where v_contact is not null),
    a as (
      select c.uid, c.ord, public.catering_refund_notice_address(u.email) as addr,
             case when u.language in ('en', 'es') then u.language else 'en' end as lang
        from c join public.users u on u.id = c.uid
       where public.catering_refund_notice_address(u.email) is not null),
    by_user as (select distinct on (a.uid) a.* from a order by a.uid, a.ord),
    by_addr as (select distinct on (b.addr) b.* from by_user b order by b.addr, b.ord, b.uid)
    select d.uid, d.addr, d.lang from by_addr d order by d.ord, d.uid;
end $$;

-- The arm credential of a request differs from its payment's complete-read credential (or it recorded none): the
-- case where release and attach refuse `credential_changed` (0359:1732-1735, :1819-1822) [O-7].
create function public.catering_refund_notice_credential_held(p_request_id uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((
    select r.arm_credential_fp is null or s.credential_fp is distinct from r.arm_credential_fp
           or s.account_slot is distinct from r.arm_account_slot or s.livemode is distinct from r.arm_livemode
      from public.catering_refund_requests r
      left join public.catering_refund_payment_state s on s.payment_id = r.payment_id
     where r.id = p_request_id), false)
$$;

-- [O2-7] Table 2.6b: when a staff occurrence still holds.
create function public.catering_refund_notice_holds(p_occurrence_id uuid) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  o public.catering_refund_notice_occurrences%rowtype;
  r public.catering_refund_requests%rowtype;
begin
  select * into o from public.catering_refund_notice_occurrences x where x.id = p_occurrence_id;
  if not found then return false; end if;
  if o.kind in ('staff_unconfirmed', 'staff_credential_held') then
    select * into r from public.catering_refund_requests x where x.id = o.request_id;
    if not found or r.status <> 'pending' or r.create_armed_at is null or r.stripe_refund_id is not null then return false; end if;
    if o.kind = 'staff_credential_held' then return public.catering_refund_notice_credential_held(r.id); end if;
    return not exists (select 1 from public.catering_refund_observed m where m.request_id = r.id)
       and not public.catering_refund_notice_credential_held(r.id);
  elsif o.kind in ('staff_dashboard_refund', 'staff_unmatched_refund') then
    return coalesce((select c.kind <> 'bound' from public.catering_refund_claims(o.payment_id) c where c.refund_id = o.refund_id), false);
  elsif o.kind = 'staff_reversal' then
    -- [BB6] the wording is bound to the observed event: it holds while that status is still the mirror's
    return exists (select 1 from public.catering_refund_observed m
                    where m.refund_id = o.refund_id and m.status is not distinct from o.observed_status);
  elsif o.kind = 'staff_tell_customer' then
    -- [BB6] never after the refund is failed / canceled
    return coalesce((select public.catering_refund_notice_status_class(m.status) <> 'final_failure'
                       from public.catering_refund_observed m where m.refund_id = o.refund_id), false);
  end if;
  return true; -- released, attached, late_after_release: an event that happened
end $$;

-- [AA8] The receipt sentence key of a refund, from its receipt delivery AS IT IS: r_sent | r_maybe_sent | r_not_sent | r_none.
create function public.catering_refund_notice_receipt_sentence(p_refund_id text) returns text
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((
    select case when d.state = 'accepted' then 'r_sent'
                when d.state in ('possibly_sent', 'delivery_unknown') then 'r_maybe_sent'
                else 'r_not_sent' end
      from public.catering_refund_notices d
     where d.refund_id = p_refund_id and d.kind = 'customer_receipt' and d.recipient_key = 'customer'
     order by d.created_at limit 1), 'r_none')
$$;

-- [B2-21] The closed table 2.3b: a receipt terminal that raises `staff_tell_customer`.
create function public.catering_refund_notice_tells(p_state text, p_reason text) returns boolean
language sql immutable set search_path = pg_catalog, public as $$
  select coalesce(case p_state
    when 'suppressed' then p_reason in ('no_payer', 'payer_mismatch', 'shop_mismatch', 'no_live_revision', 'no_address',
                                        'customer_inactive', 'recipient_changed', 'refund_changed', 'payment_ineligible',
                                        'currency_unsupported')
    when 'timeout' then true
    when 'too_late' then true
    when 'send_failed' then true
    when 'delivery_unknown' then true
    else false end, false)
$$;

-- ── The fan-out: the ONE statement group that inserts occurrences and, for a live one, its deliveries ────
-- Called with the control row already held FOR UPDATE (scan in _begin, _observe, catering_refund_notices_set).
-- p_mode:  'observe'  sightings (new and changed, NEWEST first [BB7], at most p_limit; the overflow is counted) and
--                     the refund-keyed kinds due at a first sighting, and reversals;
--          'scan'     observe's work, plus the request kinds, the per-pass refund kinds (unmatched, late after
--                     release), the tells and the reserved customer reversal;
--          'set'      scan's work at the turn-on instant, everything BASELINE (never mailed); a refund whose receipt
--                     was already attempted keeps its changed status unrecorded, so the next live pass notifies [O3-5];
--          'tells'    ONLY the tells (step 4), for `_end`: a receipt that reached a YES terminal in a pass has its staff
--                     item in that SAME pass [FX-6] [BB3].
-- p_pays [GG1]: 'set' ONLY, and required there: the baseline payment set notices_set(true) locked FOR KEY SHARE, in
--   ascending id, BEFORE its first batch. A 'set' batch considers ONLY candidates on those payments (the sightings, the
--   overflow and the scan kinds alike), so it never locks a payment out of order; a payment that appears while the
--   statement runs is left to the next live pass. Any other mode refuses a set.
-- Locks: FOR KEY SHARE on every users row, then every payment row, its inserts reference, each in ONE ordered
-- statement, BEFORE the first insert [AA3]. The delivery mode is read in the SAME statement as each delivery INSERT [AA5].
-- [GG5] the statement that inserts a RECOVERY staff_reversal (a `succeeded` sighting with an open recovery obligation or a
--   withheld receipt) also ends every still-unattempted receipt of that refund: `withheld` / `failure_notified` (step
--   F1). Sending a staff failure notice was started; the customer is never emailed about it afterwards (Juan Q1).
create function public.catering_refund_notice_fanout(p_mode text, p_limit integer, p_pays uuid[]) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_now timestamptz := clock_timestamp();
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 5000);
  v_set boolean := p_mode = 'set';
  v_scan boolean := p_mode in ('scan', 'set');
  v_tells_only boolean := p_mode = 'tells';
  v_on timestamptz;
  v_sight jsonb;
  v_need bigint;
  v_cand jsonb := '[]'::jsonb;
  v_more jsonb;
  v_users uuid[];
  v_pays uuid[];
  v_ins jsonb;
  v_occ bigint := 0;
  v_del bigint := 0;
  v_notified bigint := 0;
begin
  if p_mode is null or p_mode not in ('observe', 'scan', 'set', 'tells') then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  if v_set is distinct from (p_pays is not null) then raise exception 'invalid_request' using errcode = 'P0001'; end if;  -- [GG1]
  select c.on_since into v_on from public.catering_refund_notice_control c where c.id;

  -- 1. Sightings [BB2, KK2]: first sighting, changed status, or live success with a recovery still owed.
  v_sight := '[]'::jsonb; v_need := 0;
  if not v_tells_only then
  with last as (
    select distinct on (o.refund_id) o.refund_id, o.observed_seq, o.observed_status
      from public.catering_refund_notice_occurrences o
     where o.kind = 'refund_sighting'
     order by o.refund_id, o.observed_seq desc),
  need as (
    select m.refund_id, m.payment_id, m.status, m.first_seen_at, m.stripe_created_at, m.meta_request_id,
           coalesce(l.observed_seq, 0) + 1 as seq, l.refund_id is null as first, obligation.recovery_open,
           greatest(m.first_seen_at, coalesce(m.status_changed_at, m.first_seen_at)) as order_at
      from public.catering_refund_observed m
      left join last l on l.refund_id = m.refund_id
      cross join lateral (
        select exists (
          select 1 from public.catering_refund_notice_occurrences owed
           where owed.refund_id = m.refund_id and owed.kind = 'recovery_owed'
             and not exists (
               select 1 from public.catering_refund_notice_occurrences r
                where r.refund_id = owed.refund_id and r.kind = 'staff_reversal' and r.decision = 'live'
                  and r.observed_status = 'succeeded' and r.observed_seq > owed.observed_seq
                  and exists (select 1 from public.catering_refund_notices d
                               where d.occurrence_id = r.id and d.state <> 'obsolete')
                  and not exists (select 1 from public.catering_refund_notices d
                                   where d.occurrence_id = r.id and d.state = 'obsolete'
                                     and d.reason is distinct from 'duplicate_destination'))) as recovery_open
      ) obligation
     where (l.refund_id is null or l.observed_status is distinct from m.status
            or (p_mode in ('scan', 'observe') and m.status = 'succeeded' and obligation.recovery_open))
       -- [GG1] a baseline batch: only the payments the turn-on locked before its first batch
       and (not v_set or m.payment_id in (select unnest(p_pays)))
       -- [O3-5] at the turn-on a changed status of a refund whose receipt was ATTEMPTED is never baselined away
       and not (v_set and l.refund_id is not null and exists (
             select 1 from public.catering_refund_notices d
              where d.refund_id = m.refund_id and d.kind = 'customer_receipt' and d.attempts > 0))),
  pick as (select * from need order by order_at desc, refund_id limit v_limit)
  select coalesce(jsonb_agg(jsonb_build_object(
           'refund_id', k.refund_id, 'payment_id', k.payment_id, 'status', k.status, 'seq', k.seq, 'first', k.first,
           'shop', (select q.location_id from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id where p.id = k.payment_id),
           'eligible', coalesce((select f.o_eligible from public.catering_refund_payment_figures(k.payment_id) f), false),
           'claim', (select c.kind from public.catering_refund_claims(k.payment_id) c where c.refund_id = k.refund_id),
           'named_code', (select r.last_error_code from public.catering_refund_requests r
                           where r.id = k.meta_request_id and r.payment_id = k.payment_id),
           'decision', case when v_set then 'baseline'
                            when not k.first then 'live'
                            when v_on is not null and k.first_seen_at >= v_on and k.stripe_created_at >= v_on then 'live'
                            else 'baseline' end,
           'decided_receipt', exists (select 1 from public.catering_refund_notices d
                                       where d.refund_id = k.refund_id and d.kind = 'customer_receipt'
                                         and d.first_success_seen_at is not null),
           -- [FX-5] what a later success must correct: a withheld receipt or an open recovery obligation
           'receipt_withheld', exists (select 1 from public.catering_refund_notices d
                                        where d.refund_id = k.refund_id and d.kind = 'customer_receipt' and d.state = 'withheld'),
           'recovery_open', k.recovery_open)
           order by k.order_at desc, k.refund_id), '[]'::jsonb),
         (select count(*) from need)
    into v_sight, v_need from pick k;
  end if;

  -- The sightings and what a sighting raises.
  select coalesce(jsonb_agg(x.c), '[]'::jsonb) into v_cand from (
    select jsonb_build_object('kind', 'refund_sighting', 'key', s ->> 'refund_id' || '#' || (s ->> 'seq'),
             'decision', s ->> 'decision', 'refund_id', s ->> 'refund_id', 'payment_id', s ->> 'payment_id',
             'shop', s ->> 'shop', 'claim', s ->> 'claim', 'seq', (s ->> 'seq')::int, 'status', s -> 'status',
             'trigger_at', v_now) as c
      from jsonb_array_elements(v_sight) s
    union all
    select jsonb_build_object('kind', 'customer_receipt', 'key', s ->> 'refund_id', 'decision', s ->> 'decision',
             'refund_id', s ->> 'refund_id', 'payment_id', s ->> 'payment_id', 'shop', s ->> 'shop', 'claim', s ->> 'claim',
             'trigger_at', v_now)
      from jsonb_array_elements(v_sight) s where (s ->> 'first')::boolean and (s ->> 'eligible')::boolean
    union all
    select jsonb_build_object('kind', 'staff_dashboard_refund', 'key', s ->> 'refund_id', 'decision', s ->> 'decision',
             'refund_id', s ->> 'refund_id', 'payment_id', s ->> 'payment_id', 'shop', s ->> 'shop', 'claim', s ->> 'claim',
             'trigger_at', v_now)
      from jsonb_array_elements(v_sight) s where (s ->> 'first')::boolean and s ->> 'claim' = 'none'
    union all
    select jsonb_build_object('kind', case when s ->> 'claim' = 'released' and s ->> 'named_code' = 'released_no_refund'
                                           then 'staff_late_after_release' else 'staff_unmatched_refund' end,
             'key', s ->> 'refund_id', 'decision', s ->> 'decision',
             'refund_id', s ->> 'refund_id', 'payment_id', s ->> 'payment_id', 'shop', s ->> 'shop', 'claim', s ->> 'claim',
             'trigger_at', v_now)
      from jsonb_array_elements(v_sight) s where (s ->> 'first')::boolean and s ->> 'claim' in ('duplicate', 'released')
    union all
    -- [BB1] [BB8] the staff notice: a final failure at any sighting; any non-succeeded status after a decided receipt;
    -- [FX-5] a later `succeeded` of a refund with a withheld receipt or an open recovery obligation (staff only)
    select jsonb_build_object('kind', 'staff_reversal', 'key', s ->> 'refund_id' || '@' || (s ->> 'seq'),
             'decision', s ->> 'decision', 'refund_id', s ->> 'refund_id', 'payment_id', s ->> 'payment_id',
             'shop', s ->> 'shop', 'claim', s ->> 'claim', 'seq', (s ->> 'seq')::int, 'status', s -> 'status', 'trigger_at', v_now,
             -- [GG5] a RECOVERY item: its insert also ends the refund's unattempted receipt (failure_notified)
             'recovery', (s ->> 'status') = 'succeeded' and not (s ->> 'first')::boolean
                         and ((s ->> 'receipt_withheld')::boolean or (s ->> 'recovery_open')::boolean))
      from jsonb_array_elements(v_sight) s
     where public.catering_refund_notice_status_class(s ->> 'status') = 'final_failure'
        or ((s ->> 'status') is distinct from 'succeeded' and (s ->> 'decided_receipt')::boolean)
        or ((s ->> 'status') = 'succeeded' and not (s ->> 'first')::boolean
            and ((s ->> 'receipt_withheld')::boolean or (s ->> 'recovery_open')::boolean))) x;

  if v_scan then
    -- 2. The per-pass refund kinds, from every mirror row's CURRENT claim: unmatched at once (duplicate; a `released`
    --    claim whose named request is not a release), late after release, unmatched after the 24-hour wait [O-5].
    select v_cand || coalesce(jsonb_agg(x.c), '[]'::jsonb) into v_cand from (
      select jsonb_build_object('kind', case when c.kind = 'released' and r.last_error_code = 'released_no_refund'
                                             then 'staff_late_after_release' else 'staff_unmatched_refund' end,
               'key', m.refund_id,
               'decision', case when not v_set and v_on is not null and m.first_seen_at >= v_on and m.stripe_created_at >= v_on
                                then 'live' else 'baseline' end,
               'refund_id', m.refund_id, 'payment_id', m.payment_id,
               'shop', (select q.location_id from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id where p.id = m.payment_id),
               'claim', c.kind, 'trigger_at', v_now) as c
        from public.catering_refund_observed m
        cross join lateral public.catering_refund_claims(m.payment_id) c
        left join public.catering_refund_requests r on r.id = m.meta_request_id and r.payment_id = m.payment_id
       where c.refund_id = m.refund_id
         and (not v_set or m.payment_id in (select unnest(p_pays)))  -- [GG1]
         and exists (select 1 from public.catering_refund_notice_occurrences s where s.kind = 'refund_sighting' and s.refund_id = m.refund_id)
         and (c.kind in ('duplicate', 'released')
              or (c.kind in ('mismatch', 'ambiguous', 'unarmed', 'foreign', 'candidate')
                  and m.first_seen_at + public.catering_refund_notice_claim_wait() <= v_now))
         and not exists (select 1 from public.catering_refund_notice_occurrences o
                          where o.kind in ('staff_unmatched_refund', 'staff_late_after_release') and o.refund_id = m.refund_id)) x;

    -- 3. The request kinds [Y7] [O-7]. Trigger instants: armed + 15 min; the complete read that saw the credential;
    --    the release; the attach.
    select v_cand || coalesce(jsonb_agg(x.c), '[]'::jsonb) into v_cand from (
      select jsonb_build_object('kind', y.kind, 'key', y.id::text,
               'decision', case when not v_set and v_on is not null and y.trigger_at >= v_on then 'live' else 'baseline' end,
               'request_id', y.id, 'payment_id', y.payment_id, 'shop', y.location_id, 'trigger_at', y.trigger_at) as c
        from (
          select r.id, r.payment_id, r.location_id,
                 case when public.catering_refund_notice_credential_held(r.id) then 'staff_credential_held' else 'staff_unconfirmed' end as kind,
                 case when public.catering_refund_notice_credential_held(r.id)
                      then coalesce(s.last_complete_read_recorded_at, r.create_armed_at)
                      else r.create_armed_at + public.catering_refund_notice_unconfirmed_after() end as trigger_at
            from public.catering_refund_requests r
            left join public.catering_refund_payment_state s on s.payment_id = r.payment_id
           where r.status = 'pending' and r.create_armed_at is not null and r.stripe_refund_id is null
             and (public.catering_refund_notice_credential_held(r.id)
                  or (r.create_armed_at + public.catering_refund_notice_unconfirmed_after() <= v_now
                      and not exists (select 1 from public.catering_refund_observed m where m.request_id = r.id)))
          union all
          select r.id, r.payment_id, r.location_id, 'staff_released', r.resolved_at
            from public.catering_refund_requests r
           where r.status = 'failed' and r.last_error_code = 'released_no_refund' and r.resolved_at is not null
          union all
          select r.id, r.payment_id, r.location_id, 'staff_attached', r.resolved_at
            from public.catering_refund_requests r
           where r.status = 'submitted' and r.resolved_by is not null and r.resolved_at is not null) y
       where (not v_set or y.payment_id in (select unnest(p_pays)))  -- [GG1]
         and not exists (select 1 from public.catering_refund_notice_occurrences o
                          where o.kind = y.kind and o.occurrence_key = y.id::text)) x;
  end if;

  if p_mode in ('scan', 'tells') then
    -- 4. Tells [B2-21] [BB3] [BB6] [BB8]: a live receipt in a YES terminal, never baselined [O2-13], never while the
    --    refund is failed / canceled; raised when the refund is succeeded, AT ONCE for `recipient_changed` (in the SAME
    --    pass: `_end` runs this step again [FX-6]), and at the dated end of the waiting (created + 50 days) otherwise.
    select v_cand || coalesce(jsonb_agg(x.c), '[]'::jsonb) into v_cand from (
      select jsonb_build_object('kind', 'staff_tell_customer', 'key', d.refund_id, 'decision', 'live',
               'refund_id', d.refund_id, 'payment_id', d.payment_id,
               'shop', (select q.location_id from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id where p.id = d.payment_id),
               'trigger_at', v_now) as c
        from public.catering_refund_notices d
        join public.catering_refund_observed m on m.refund_id = d.refund_id
       where d.kind = 'customer_receipt'
         and public.catering_refund_notice_tells(d.state, d.reason)
         and public.catering_refund_notice_status_class(m.status) <> 'final_failure'
         and (m.status = 'succeeded' or d.reason = 'recipient_changed'
              or d.created_at + public.catering_refund_notice_held_max() <= v_now)
         and not exists (select 1 from public.catering_refund_notice_occurrences o
                          where o.kind = 'staff_tell_customer' and o.occurrence_key = d.refund_id)) x;
    -- 5. The reserved customer reversal [Y9] [B2-28]: only while reversal_mail() is true (false as shipped), and only
    --    after an ACCEPTED receipt [A3-7].
    if p_mode = 'scan' and public.catering_refund_notice_reversal_mail() then
      select v_cand || coalesce(jsonb_agg(x.c), '[]'::jsonb) into v_cand from (
        select jsonb_build_object('kind', 'customer_reversal', 'key', d.refund_id, 'decision', 'live',
                 'refund_id', d.refund_id, 'payment_id', d.payment_id,
                 'shop', (select q.location_id from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id where p.id = d.payment_id),
                 'trigger_at', v_now) as c
          from public.catering_refund_notices d
          join public.catering_refund_observed m on m.refund_id = d.refund_id
         where d.kind = 'customer_receipt' and d.state = 'accepted'
           and public.catering_refund_notice_status_class(m.status) = 'final_failure'
           and not exists (select 1 from public.catering_refund_notice_occurrences o
                            where o.kind = 'customer_reversal' and o.occurrence_key = d.refund_id)) x;
    end if;
  end if;

  -- One candidate per (kind, key); the recipients of every LIVE mailed candidate, resolved now and frozen [A2-16].
  select coalesce(jsonb_agg(z.c || jsonb_build_object('recipients',
           case when z.c ->> 'kind' = 'refund_sighting' or z.c ->> 'decision' <> 'live' then '[]'::jsonb
                when z.c ->> 'kind' in ('customer_receipt', 'customer_reversal') then '[{"key": "customer", "lang": "en+es"}]'::jsonb
                else coalesce((select jsonb_agg(jsonb_build_object('key', st.o_user_id::text, 'user_id', st.o_user_id, 'lang', st.o_language)
                                                 order by st.o_user_id)
                                 from public.catering_refund_notice_staff((z.c ->> 'payment_id')::uuid, z.c ->> 'kind',
                                                                          z.c ->> 'refund_id', (z.c ->> 'request_id')::uuid) st),
                              '[{"key": "none"}]'::jsonb) end)
           order by z.c ->> 'kind', z.c ->> 'key'), '[]'::jsonb)
    into v_cand
    from (select distinct on (c ->> 'kind', c ->> 'key') c from jsonb_array_elements(v_cand) c
           order by c ->> 'kind', c ->> 'key') z;

  -- THE LOCKS, in the one order, before the first insert [AA3]: users ascending, then payments ascending.
  select array_agg(distinct (r ->> 'user_id')::uuid order by (r ->> 'user_id')::uuid) into v_users
    from jsonb_array_elements(v_cand) c, jsonb_array_elements(c -> 'recipients') r where r ->> 'user_id' is not null;
  select array_agg(distinct (c ->> 'payment_id')::uuid order by (c ->> 'payment_id')::uuid) into v_pays
    from jsonb_array_elements(v_cand) c;
  -- [GG1] a baseline batch locks nothing the turn-on did not lock before its first batch (no live recipient exists there)
  if v_set and (v_users is not null or exists (select unnest(v_pays) except select unnest(p_pays))) then
    raise exception 'notice_baseline_out_of_order' using errcode = 'P0001';
  end if;
  if v_users is not null then
    perform 1 from public.users u where u.id = any(v_users) order by u.id for key share;
  end if;
  if v_pays is not null then
    perform 1 from public.catering_payments p where p.id = any(v_pays) order by p.id for key share;
  end if;

  -- The occurrences (once: the UNIQUE key decides). [GG5] In the SAME statement, a recovery staff_reversal it inserts
  -- ends its refund's still-unattempted receipt (F1: withheld / failure_notified): it can never schedule afterwards.
  perform set_config('co_ops.refund_notice_step', 'F1', true);
  with x as (
    select c ->> 'kind' as kind, c ->> 'key' as okey, c ->> 'decision' as decision, c ->> 'refund_id' as refund_id,
           (c ->> 'request_id')::uuid as request_id, (c ->> 'payment_id')::uuid as payment_id, (c ->> 'shop')::uuid as shop,
           c ->> 'claim' as claim, (c ->> 'seq')::int as seq, c ->> 'status' as status, (c ->> 'trigger_at')::timestamptz as trigger_at,
           coalesce((c ->> 'recovery')::boolean, false) as recovery
      from jsonb_array_elements(v_cand) c),
  ins as (
    insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, request_id, payment_id,
        location_id, claim_kind, observed_seq, observed_status, observed_at, trigger_at)
    select x.kind, x.okey, x.decision, x.refund_id, x.request_id, x.payment_id, x.shop, x.claim, x.seq, x.status,
           case when x.kind in ('refund_sighting', 'staff_reversal') then v_now end, x.trigger_at
      from x order by x.kind, x.okey
    on conflict (kind, occurrence_key) do nothing
    returning id, kind, occurrence_key, decision, refund_id),
  notified as (
    update public.catering_refund_notices d
       set state = 'withheld', reason = 'failure_notified', settled_at = v_now
      from ins join x on x.kind = ins.kind and x.okey = ins.occurrence_key
     where ins.kind = 'staff_reversal' and x.recovery
       and d.refund_id = ins.refund_id and d.kind = 'customer_receipt' and d.attempts = 0
       and d.state in ('new', 'held', 'scheduled', 'deferred')
    returning d.id)
  select coalesce(jsonb_agg(jsonb_build_object('id', ins.id, 'kind', ins.kind, 'key', ins.occurrence_key, 'decision', ins.decision)), '[]'::jsonb),
         (select count(*) from notified)
    into v_ins, v_notified from ins;
  perform set_config('co_ops.refund_notice_step', '', true);
  v_occ := jsonb_array_length(v_ins);

  -- The deliveries of every inserted LIVE mailed occurrence, born with the delivery mode read IN THIS STATEMENT:
  -- I1 `new` (live), I2 `suppressed` / `email_off` (anything else), I3 `no_recipient` (nobody; wins over I2) [O3-14].
  perform set_config('co_ops.refund_notice_step', 'I', true);
  insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, payment_id, refund_id, request_id,
      recipient_user_id, language, policy_mode, policy_decided_at, state, reason)
  select (i ->> 'id')::uuid, i ->> 'kind', r ->> 'key', (c ->> 'payment_id')::uuid, c ->> 'refund_id', (c ->> 'request_id')::uuid,
         (r ->> 'user_id')::uuid, coalesce(r ->> 'lang', 'en'), md.mode, clock_timestamp(),
         case when r ->> 'key' = 'none' then 'no_recipient' when md.mode = 'live' then 'new' else 'suppressed' end,
         case when r ->> 'key' <> 'none' and md.mode <> 'live' then 'email_off' end
    from jsonb_array_elements(v_ins) i
    join jsonb_array_elements(v_cand) c on c ->> 'kind' = i ->> 'kind' and c ->> 'key' = i ->> 'key'
    cross join lateral jsonb_array_elements(c -> 'recipients') r
    cross join (select public.catering_refund_notice_mode() as mode) md
   where i ->> 'decision' = 'live' and i ->> 'kind' <> 'refund_sighting'
   order by (i ->> 'id')::uuid, r ->> 'key';
  get diagnostics v_del = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);

  return jsonb_build_object(
    'sighted', jsonb_array_length(v_sight),
    'first_sightings', (select count(*) from jsonb_array_elements(v_sight) s where (s ->> 'first')::boolean),
    'overflow', greatest(v_need - jsonb_array_length(v_sight), 0),
    'occurrences', v_occ,
    'live', (select count(*) from jsonb_array_elements(v_ins) i where i ->> 'decision' = 'live' and i ->> 'kind' <> 'refund_sighting'),
    'baseline', (select count(*) from jsonb_array_elements(v_ins) i where i ->> 'decision' = 'baseline' and i ->> 'kind' <> 'refund_sighting'),
    'by_kind', coalesce((select jsonb_object_agg(k.kind, k.n) from (
                 select i ->> 'kind' as kind, count(*) as n from jsonb_array_elements(v_ins) i group by 1) k), '{}'::jsonb),
    'deliveries', v_del,
    'failure_notified', v_notified);
end $$;

-- ── The scan's state edges (no I/O; set-based; each statement names its edge) ───────────────────────────
-- TIE-BREAK at one instant [BB7] [A3-8]: the status edges (S2, S4, S4r, S1, S5) run first, then the dated ends (S3,
-- S6, S7, S8), all at the database clock of this call. A row a status edge moved is judged by the dated ends in its
-- new state. A dated end is reached AT its instant (`<=`).
create function public.catering_refund_notice_status_edges() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_now timestamptz := clock_timestamp();
  n1 bigint; n2 bigint; n4 bigint; n4r bigint; n5 bigint;
begin
  perform set_config('co_ops.refund_notice_step', 'S2', true);
  update public.catering_refund_notices d
     set state = 'withheld', reason = case m.status when 'canceled' then 'refund_canceled' else 'refund_failed' end, settled_at = v_now
    from public.catering_refund_observed m
   where m.refund_id = d.refund_id and d.kind = 'customer_receipt' and d.state = 'held'
     and public.catering_refund_notice_status_class(m.status) = 'final_failure';
  get diagnostics n2 = row_count;
  perform set_config('co_ops.refund_notice_step', 'S4', true);
  update public.catering_refund_notices d
     set state = case when public.catering_refund_notice_status_class(m.status) = 'final_failure' then 'withheld' else 'held' end,
         reason = case when public.catering_refund_notice_status_class(m.status) <> 'final_failure' then null
                       when m.status = 'canceled' then 'refund_canceled' else 'refund_failed' end,
         settled_at = case when public.catering_refund_notice_status_class(m.status) = 'final_failure' then v_now end
    from public.catering_refund_observed m
   where m.refund_id = d.refund_id and d.kind = 'customer_receipt' and d.attempts = 0
     and (d.state = 'scheduled' or (d.state = 'deferred' and d.recipient_decided_at is not null))
     and public.catering_refund_notice_status_class(m.status) <> 'success';
  get diagnostics n4 = row_count;
  perform set_config('co_ops.refund_notice_step', 'S4r', true);
  update public.catering_refund_notices d set state = 'obsolete', settled_at = v_now
    from public.catering_refund_observed m
   where m.refund_id = d.refund_id and d.kind = 'customer_reversal' and d.attempts = 0
     and d.state in ('new', 'scheduled', 'deferred')
     and public.catering_refund_notice_status_class(m.status) <> 'final_failure';
  get diagnostics n4r = row_count;
  perform set_config('co_ops.refund_notice_step', 'S1', true);
  update public.catering_refund_notices d
     set state = 'scheduled',
         first_success_seen_at = coalesce(d.first_success_seen_at, v_now),
         send_not_before = coalesce(d.send_not_before, v_now + public.catering_refund_notice_hold() + public.catering_refund_notice_margin())
    from public.catering_refund_observed m
   where m.refund_id = d.refund_id and d.kind = 'customer_receipt' and d.state = 'held'
     and public.catering_refund_notice_status_class(m.status) = 'success'
     -- [HH2] never once B1 admitted a staff failure notice, or a receipt was withheld (the row stays `held` for
     -- GG5's statement). The scan holds the control row FOR UPDATE: no B2 writer of those rows runs meanwhile.
     and not exists (select 1 from public.catering_refund_notices x
                      where x.refund_id = d.refund_id and x.kind = 'customer_receipt' and x.state = 'withheld')
     and not exists (select 1 from public.catering_refund_notice_occurrences o
                      where o.refund_id = d.refund_id and o.kind = 'recovery_owed');
  get diagnostics n1 = row_count;
  perform set_config('co_ops.refund_notice_step', 'S5', true);
  -- [GG4] WHY, recorded at the moment it goes obsolete: a reversal notice whose refund is back to `succeeded` = `recovered`
  update public.catering_refund_notices d set state = 'obsolete', settled_at = v_now,
         reason = case when d.kind = 'staff_reversal' and exists (
                         select 1 from public.catering_refund_notice_occurrences o
                           join public.catering_refund_observed m on m.refund_id = o.refund_id
                          where o.id = d.occurrence_id and m.status = 'succeeded'
                            and public.catering_refund_notice_status_class(o.observed_status) <> 'success') then 'recovered' end
   where d.kind not in ('customer_receipt', 'customer_reversal') and d.attempts = 0
     and d.state in ('new', 'scheduled', 'deferred')
     and not public.catering_refund_notice_holds(d.occurrence_id);
  get diagnostics n5 = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);
  return jsonb_build_object('S1', n1, 'S2', n2, 'S4', n4, 'S4r', n4r, 'S5', n5);
end $$;

-- Table X: every non-terminal state's dated end, at a write-once instant [AA6]. These are the ONLY edges that run while
-- notices are OFF or the app runs in maintenance (env OFF) [O2-2] [BB7].
-- [KK1] An owed tell ages only from its recorded offer in the current ON period.
create function public.catering_refund_notice_dated_ends() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_now timestamptz := clock_timestamp();
  v_on timestamptz;
  n3 bigint; n6 bigint; n7 bigint; n8 bigint;
begin
  select case when c.notices_on then c.on_since end into v_on from public.catering_refund_notice_control c where c.id;
  perform set_config('co_ops.refund_notice_step', 'S3', true);
  update public.catering_refund_notices d set state = 'timeout', reason = 'held_too_long', settled_at = v_now
   where d.state = 'held' and d.created_at + public.catering_refund_notice_held_max() <= v_now;
  get diagnostics n3 = row_count;
  perform set_config('co_ops.refund_notice_step', 'S6', true);
  update public.catering_refund_notices d set state = 'too_late', settled_at = v_now
   where d.kind in ('customer_receipt', 'customer_reversal') and d.attempts = 0
     and (d.state = 'scheduled' or (d.state = 'deferred' and d.recipient_decided_at is not null))
     and d.send_not_before + public.catering_refund_notice_too_late() <= v_now;
  get diagnostics n6 = row_count;
  perform set_config('co_ops.refund_notice_step', 'S7', true);
  update public.catering_refund_notices d set state = 'too_late', settled_at = v_now
   where d.attempts = 0
     and case when d.delivery_owed
              then d.first_offered_at >= v_on and d.first_offered_at + public.catering_refund_notice_too_late() <= v_now
              else d.created_at + public.catering_refund_notice_too_late() <= v_now end
     and (d.state = 'new' or (d.state = 'deferred' and d.recipient_decided_at is null)
          or (d.kind not in ('customer_receipt', 'customer_reversal') and d.state in ('scheduled', 'deferred')));
  get diagnostics n7 = row_count;
  perform set_config('co_ops.refund_notice_step', 'S8', true);
  update public.catering_refund_notices d set state = 'delivery_unknown', reason = 'cutoff_reached', settled_at = v_now
   where d.state = 'possibly_sent' and d.io_cutoff_at <= v_now;
  get diagnostics n8 = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);
  return jsonb_build_object('S3', n3, 'S6', n6, 'S7', n7, 'S8', n8);
end $$;

-- ── The render inputs of one delivery (stable; ids, cents, dates and the ONE address the row is for) ─────
create function public.catering_refund_notice_render(p_notice_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  d public.catering_refund_notices%rowtype;
  o public.catering_refund_notice_occurrences%rowtype;
  m public.catering_refund_observed%rowtype;
  r public.catering_refund_requests%rowtype;
  rc record;
  cu record;
  v_shop record;
  v_live record;
  v_addr text;
  v_fp text;
  v_principal uuid;
  v_order_code text;
  v_tell_state text;
  v_tell_reason text;
  v_greeting text;
  v_unmatched text;
begin
  select * into d from public.catering_refund_notices x where x.id = p_notice_id;
  if not found then return null; end if;
  select * into o from public.catering_refund_notice_occurrences x where x.id = d.occurrence_id;
  if d.refund_id is not null then select * into m from public.catering_refund_observed x where x.refund_id = d.refund_id; end if;
  if d.request_id is not null then select * into r from public.catering_refund_requests x where x.id = d.request_id; end if;
  select l.id, l.event_date, l.pipeline_id, l.location_id into v_live
    from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id
    left join public.catering_quotes l on coalesce(l.root_id, l.id) = coalesce(q.root_id, q.id) and l.superseded_at is null
   where p.id = d.payment_id order by l.id limit 1;
  select lo.name, lo.code into v_shop from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id
    join public.locations lo on lo.id = q.location_id where p.id = d.payment_id;
  -- the staff-safe order reference (twin of cateringOrderCode, lib/report-digests-compose.ts): an ezCater code only
  select case when pl.contact_name ~* '^ezcater order[[:space:]]+[^[:space:]]+$'
              then '#' || regexp_replace(btrim(pl.contact_name), '^[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+', '') end
    into v_order_code from public.catering_pipeline pl where pl.id = v_live.pipeline_id;
  if d.kind in ('customer_receipt', 'customer_reversal') then
    select * into cu from public.catering_refund_notice_customer(d.payment_id);
    v_greeting := cu.o_greeting;
    if d.recipient_decided_at is null then
      v_addr := case when cu.o_outcome = 'ok' then cu.o_address end; v_fp := cu.o_fp; v_principal := cu.o_customer_id;
    else
      v_addr := d.recipient_address; v_fp := d.recipient_fp; v_principal := d.payer_customer_id;
    end if;
  elsif d.recipient_user_id is not null then
    if d.recipient_decided_at is null then
      v_addr := public.catering_refund_notice_address((select u.email from public.users u where u.id = d.recipient_user_id));
      v_fp := public.catering_refund_notice_fp(v_addr);
    else
      v_addr := d.recipient_address; v_fp := d.recipient_fp;
    end if;
    v_principal := d.recipient_user_id;
  end if;
  if d.kind = 'staff_tell_customer' then
    select x.state, x.reason into v_tell_state, v_tell_reason from public.catering_refund_notices x
     where x.refund_id = d.refund_id and x.kind = 'customer_receipt' order by x.created_at limit 1;
  end if;
  if d.kind = 'staff_unmatched_refund' then
    v_unmatched := case when o.claim_kind = 'duplicate' then 'paid_by_other'
                        when o.claim_kind = 'released' then 'never_sent'
                        else 'does_not_match' end;
  end if;
  return jsonb_build_object(
    'notice_id', d.id, 'kind', d.kind, 'state', d.state, 'attempts', d.attempts, 'language', d.language,
    'decided', d.recipient_decided_at is not null,
    'refund_id', d.refund_id, 'request_id', d.request_id, 'payment_id', d.payment_id,
    'amount_cents', coalesce(d.amount_cents, m.amount_cents, r.amount_cents),
    'currency', coalesce(d.currency, m.currency, 'usd'),
    'refund_created_at', m.stripe_created_at,
    'shop_name', v_shop.name, 'shop_code', v_shop.code, 'order_code', v_order_code,
    'event_date', v_live.event_date, 'quote_id', v_live.id,
    'greeting', v_greeting,
    'reason_code', r.reason_code,
    'resolver_name', (select u.name from public.users u where u.id = r.resolved_by),
    'releasable_at', r.create_armed_at + interval '24 hours',
    'status_word', case when d.kind = 'staff_reversal' then public.catering_refund_notice_status_word(o.observed_status) end,
    'sentence_key', case when d.kind = 'staff_reversal'
                         then public.catering_refund_notice_status_word(o.observed_status) || ':' || public.catering_refund_notice_receipt_sentence(d.refund_id) end,
    'tell_group', case when d.kind = 'staff_tell_customer' then case when v_tell_state = 'delivery_unknown' then 'maybe_sent' else 'not_sent' end end,
    'tell_reason', case when d.kind = 'staff_tell_customer' then coalesce(v_tell_reason, v_tell_state) end,
    'unmatched_case', v_unmatched,
    'address', v_addr, 'address_fp', v_fp, 'principal', v_principal,
    'envelope', d.envelope, 'sent_to', d.sent_to, 'sent_from', d.sent_from, 'sent_reply_to', d.sent_reply_to,
    'provider_fp', d.provider_fp, 'idempotency_key', d.idempotency_key, 'frozen_sentence_key', d.sentence_key);
end $$;

-- ── The guards (invoker; owner-only EXECUTE; four triggers by name, each checked by installed()) ─────────
create function public.catering_refund_notice_occurrences_guard_ins() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  v_ro boolean := coalesce(current_setting('co_ops.refund_notice_step', true), '') = 'RO';
begin
  if v_ro <> (new.kind = 'recovery_owed') or (v_ro and new.decision <> 'live') then
    raise exception 'refund_notice_bad_insert' using errcode = 'P0001', detail = 'recovery_owed';
  end if;
  if new.kind = 'staff_tell_customer' and new.decision <> 'live' then
    raise exception 'refund_notice_tell_never_baseline' using errcode = 'P0001';  -- [O2-13]
  end if;
  if new.kind = 'customer_reversal' and not public.catering_refund_notice_reversal_mail() then
    raise exception 'refund_notice_reversal_mail_off' using errcode = 'P0001';  -- [Y9] never produced while false
  end if;
  return new;
end $$;

create function public.catering_refund_notice_occurrences_guard_upd() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  raise exception 'refund_notice_occurrence_immutable' using errcode = 'P0001';
end $$;

create function public.catering_refund_notices_guard_ins() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  o record;
begin
  if (coalesce(current_setting('co_ops.refund_notice_step', true), '') = 'IT') <> new.delivery_owed
     or (new.delivery_owed and new.kind <> 'staff_tell_customer') then
    raise exception 'refund_notice_bad_insert' using errcode = 'P0001', detail = 'delivery_owed';
  end if;
  select x.kind, x.decision into o from public.catering_refund_notice_occurrences x where x.id = new.occurrence_id;
  if not found or o.decision <> 'live' or o.kind = 'refund_sighting' or o.kind is distinct from new.kind then
    raise exception 'refund_notice_bad_insert' using errcode = 'P0001', detail = 'occurrence';
  end if;
  if not ((new.state = 'new' and new.reason is null and new.policy_mode = 'live' and new.recipient_key <> 'none')           -- I1
       or (new.state = 'suppressed' and new.reason = 'email_off' and new.policy_mode <> 'live' and new.recipient_key <> 'none') -- I2
       or (new.state = 'no_recipient' and new.reason is null and new.recipient_key = 'none'
           and new.kind not in ('customer_receipt', 'customer_reversal'))) then                                                  -- I3
    raise exception 'refund_notice_bad_insert' using errcode = 'P0001', detail = 'state';
  end if;
  if num_nonnulls(new.recipient_address, new.recipient_fp, new.allowlist_outcome, new.payer_customer_id, new.recipient_decided_at,
                  new.amount_cents, new.currency, new.first_success_seen_at, new.send_not_before, new.first_evaluated_at,
                  new.last_evaluated_at, new.last_evaluation_claim, new.lease_claim, new.lease_until, new.idempotency_key,
                  new.envelope, new.envelope_fp, new.sent_to, new.sent_from, new.sent_reply_to, new.provider_fp,
                  new.sentence_key, new.first_io_at, new.io_cutoff_at, new.provider_message_id, new.last_error_code,
                  new.first_offered_at, new.settled_at) <> 0
     or new.attempts <> 0 or new.evaluations <> 0 then
    raise exception 'refund_notice_bad_insert' using errcode = 'P0001', detail = 'write_once';
  end if;
  return new;
end $$;

-- Table E: the ONLY state changes, each declared by the function that makes it (co_ops.refund_notice_step).
create function public.catering_refund_notices_guard_upd() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  v_step text := coalesce(current_setting('co_ops.refund_notice_step', true), '');
  v_old jsonb;
  v_new jsonb;
  k text;
  v_from text[];
  v_to text[];
  v_cust boolean;
  v_dec boolean;
  v_why text;
begin
  if tg_op = 'DELETE' then raise exception 'refund_notice_immutable' using errcode = 'P0001'; end if;
  v_old := to_jsonb(old) - 'lease_claim' - 'lease_until';
  v_new := to_jsonb(new) - 'lease_claim' - 'lease_until';
  if v_step = 'lease' then
    -- a lease-only update: nothing but the two lease columns moves (allowed on any row, terminal ones included: _end
    -- releases what its run leased)
    if v_new is distinct from v_old then raise exception 'refund_notice_bad_update' using errcode = 'P0001', detail = 'lease'; end if;
    return new;
  end if;
  if new.lease_claim is distinct from old.lease_claim or new.lease_until is distinct from old.lease_until then
    raise exception 'refund_notice_bad_update' using errcode = 'P0001', detail = 'lease_by_edge';
  end if;
  if v_step = 'O' then
    if not old.delivery_owed or old.first_offered_at is not null or new.first_offered_at is null
       or old.lease_claim is null or old.lease_until is null or new.first_offered_at >= old.lease_until
       or old.attempts <> 0 or old.state not in ('new', 'scheduled', 'deferred')
       or (v_new - 'first_offered_at') is distinct from (v_old - 'first_offered_at') then
      raise exception 'refund_notice_bad_update' using errcode = 'P0001', detail = 'offer';
    end if;
    return new;
  end if;
  -- identity
  foreach k in array array['id', 'occurrence_id', 'kind', 'recipient_key', 'payment_id', 'refund_id', 'request_id',
                           'recipient_user_id', 'language', 'policy_mode', 'policy_decided_at', 'created_at', 'delivery_owed', 'first_offered_at'] loop
    if v_new -> k is distinct from v_old -> k then raise exception 'refund_notice_immutable' using errcode = 'P0001', detail = k; end if;
  end loop;
  -- write-once
  foreach k in array array['recipient_address', 'recipient_fp', 'allowlist_outcome', 'payer_customer_id', 'recipient_decided_at',
                           'amount_cents', 'currency', 'first_success_seen_at', 'send_not_before', 'first_evaluated_at',
                           'idempotency_key', 'envelope', 'envelope_fp', 'sent_to', 'sent_from', 'sent_reply_to', 'provider_fp',
                           'sentence_key', 'first_io_at', 'io_cutoff_at', 'provider_message_id', 'settled_at'] loop
    if jsonb_typeof(v_old -> k) is distinct from 'null' and v_old -> k is not null and v_new -> k is distinct from v_old -> k then
      raise exception 'refund_notice_immutable' using errcode = 'P0001', detail = k;
    end if;
  end loop;
  if new.attempts < old.attempts or new.evaluations < old.evaluations then
    raise exception 'refund_notice_immutable' using errcode = 'P0001', detail = 'counters';
  end if;
  -- [GG8] the decision columns are written ONLY by the UPDATE that freezes the decision (recipient_decided_at null ->
  -- set): an undecided row (D2 `deferred` included) never carries an address, so a later decision may freeze another
  if (new.recipient_address is distinct from old.recipient_address or new.recipient_fp is distinct from old.recipient_fp
      or new.allowlist_outcome is distinct from old.allowlist_outcome or new.payer_customer_id is distinct from old.payer_customer_id)
     and not (old.recipient_decided_at is null and new.recipient_decided_at is not null) then
    raise exception 'refund_notice_bad_update' using errcode = 'P0001', detail = 'address_without_decision';
  end if;
  if old.state in ('accepted', 'suppressed', 'withheld', 'obsolete', 'no_recipient', 'timeout', 'too_late', 'send_failed', 'delivery_unknown') then
    raise exception 'refund_notice_terminal' using errcode = 'P0001', detail = old.state;
  end if;
  select e.f, e.t into v_from, v_to from (values
    ('D1', array['new', 'deferred'], array['suppressed']),
    ('D2', array['new', 'deferred'], array['deferred']),
    ('D3', array['new', 'deferred'], array['timeout']),
    ('D4', array['new', 'deferred'], array['held', 'scheduled', 'withheld', 'obsolete']),
    ('D5', array['new', 'deferred'], array['scheduled', 'obsolete']),
    ('D7', array['scheduled', 'deferred'], array['deferred', 'timeout']),
    ('D8', array['new', 'deferred'], array['too_late']),
    ('F1', array['new', 'held', 'scheduled', 'deferred'], array['withheld']),
    ('S1', array['held'], array['scheduled']),
    ('S2', array['held'], array['withheld']),
    ('S3', array['held'], array['timeout']),
    ('S4', array['scheduled', 'deferred'], array['held', 'withheld']),
    ('S4r', array['new', 'scheduled', 'deferred'], array['obsolete']),
    ('S5', array['new', 'scheduled', 'deferred'], array['obsolete']),
    ('S6', array['scheduled', 'deferred'], array['too_late']),
    ('S7', array['new', 'scheduled', 'deferred'], array['too_late']),
    ('S8', array['possibly_sent'], array['delivery_unknown']),
    ('B1', array['scheduled', 'deferred'], array['possibly_sent']),
    ('B2', array['scheduled', 'deferred'], array['deferred']),
    ('B3', array['scheduled', 'deferred'], array['held', 'withheld', 'suppressed', 'obsolete']),
    ('B4', array['scheduled', 'deferred'], array['timeout']),
    ('B5', array['possibly_sent'], array['possibly_sent']),
    ('B6', array['possibly_sent'], array['delivery_unknown']),
    ('B7', array['scheduled', 'deferred'], array['too_late']),
    ('T1', array['possibly_sent'], array['accepted', 'send_failed', 'delivery_unknown'])) as e(s, f, t)
   where e.s = v_step;
  if v_from is null or not (old.state = any(v_from)) or not (new.state = any(v_to)) then
    raise exception 'refund_notice_bad_transition' using errcode = 'P0001',
      detail = coalesce(nullif(v_step, ''), 'no step') || ': ' || old.state || ' -> ' || new.state;
  end if;
  -- [FX-9] a valid state pair is not enough: the edge's KIND, its decision (recipient_decided_at / recipient_address)
  -- and its attempts, where table E requires them. `customer` = customer_receipt / customer_reversal; `decided` = the
  -- address decision was frozen (D1 / D4 / D5 froze it).
  v_cust := old.kind in ('customer_receipt', 'customer_reversal');
  v_dec := old.recipient_decided_at is not null;
  v_why := case v_step
    when 'D1' then case when v_dec or old.attempts <> 0 or new.recipient_decided_at is null then 'undecided_only' end
    when 'D2' then case when v_dec or old.attempts <> 0 or new.recipient_decided_at is not null then 'undecided_only' end
    when 'D3' then case when v_dec or old.attempts <> 0 then 'undecided_only' end
    when 'D4' then case when not v_cust then 'customer_only'
                        when v_dec or old.attempts <> 0 or new.recipient_decided_at is null or new.recipient_address is null then 'undecided_only'
                        when old.kind = 'customer_receipt' and new.state = 'obsolete' then 'reversal_only'
                        when old.kind = 'customer_reversal' and new.state in ('held', 'withheld') then 'receipt_only' end
    when 'D5' then case when v_cust then 'staff_only'
                        when v_dec or old.attempts <> 0 or new.recipient_decided_at is null then 'undecided_only'
                        when new.state = 'scheduled' and new.recipient_address is null then 'no_address' end
    when 'D7' then case when not v_cust then 'customer_only' when not v_dec or old.attempts <> 0 then 'decided_only' end
    when 'D8' then case when v_dec or old.attempts <> 0 then 'undecided_only' end
    when 'F1' then case when old.kind <> 'customer_receipt' then 'receipt_only' when old.attempts <> 0 then 'unattempted_only'
                        when new.reason is distinct from 'failure_notified' then 'failure_notified_only' end
    when 'S1' then case when old.kind <> 'customer_receipt' then 'receipt_only' when not v_dec then 'decided_only' end
    when 'S2' then case when old.kind <> 'customer_receipt' then 'receipt_only' when not v_dec then 'decided_only' end
    when 'S3' then case when old.kind <> 'customer_receipt' then 'receipt_only' when not v_dec then 'decided_only' end
    when 'S4' then case when old.kind <> 'customer_receipt' then 'receipt_only' when not v_dec or old.attempts <> 0 then 'decided_only' end
    when 'S4r' then case when old.kind <> 'customer_reversal' then 'reversal_only' when old.attempts <> 0 then 'unattempted_only' end
    when 'S5' then case when v_cust then 'staff_only' when old.attempts <> 0 then 'unattempted_only' end
    when 'S6' then case when not v_cust then 'customer_only' when not v_dec or old.attempts <> 0 then 'decided_only' end
    when 'S7' then case when old.attempts <> 0 then 'unattempted_only' when v_cust and v_dec then 'undecided_only' end
    when 'S8' then case when old.attempts < 1 then 'attempted_only' end
    when 'B1' then case when not v_dec or old.recipient_address is null or old.attempts <> 0 or new.attempts <> 1 then 'decided_only' end
    when 'B2' then case when not v_dec or old.attempts <> 0 then 'decided_only' end
    when 'B3' then case when not v_dec or old.attempts <> 0 then 'decided_only'
                        when new.state in ('held', 'withheld') and old.kind <> 'customer_receipt' then 'receipt_only'
                        when new.state = 'obsolete' and old.kind = 'customer_receipt' then 'not_a_receipt' end
    when 'B4' then case when not v_dec or old.attempts <> 0 then 'decided_only' end
    when 'B5' then case when old.attempts < 1 or new.attempts <> old.attempts + 1 then 'attempted_only' end
    when 'B6' then case when old.attempts < 1 then 'attempted_only' end
    when 'B7' then case when not v_dec or old.attempts <> 0 then 'decided_only' end
    when 'T1' then case when old.attempts < 1 then 'attempted_only'
                        when new.state = 'send_failed' and old.attempts <> 1 then 'first_attempt_only' end
  end;
  if v_why is not null then
    raise exception 'refund_notice_bad_transition' using errcode = 'P0001',
      detail = v_step || ': ' || old.kind || ' ' || old.state || ' -> ' || new.state || ' (' || v_why || ')';
  end if;
  return new;
end $$;

create trigger catering_refund_notice_occurrences_guard_ins before insert on public.catering_refund_notice_occurrences
  for each row execute function public.catering_refund_notice_occurrences_guard_ins();
create trigger catering_refund_notice_occurrences_guard_upd before update or delete on public.catering_refund_notice_occurrences
  for each row execute function public.catering_refund_notice_occurrences_guard_upd();
create trigger catering_refund_notices_guard_ins before insert on public.catering_refund_notices
  for each row execute function public.catering_refund_notices_guard_ins();
create trigger catering_refund_notices_guard_upd before update or delete on public.catering_refund_notices
  for each row execute function public.catering_refund_notices_guard_upd();

-- ── [B2-16] [A-14] Installed and intact. Never raises; false on any doubt. ──────────────────────────────
-- (1) the three tables' columns and (2) every constraint's EXACT definition (md5 over a sorted catalog listing, the
-- literals below; Postgres 18's NOT NULL rows (contype n) left out, so the check reads the same on 17 and 18); (3) RLS on, the four denials, no effective privilege for PUBLIC / anon / authenticated /
-- service_role, table-level OR column-level [FX-14]; (4) the four guard triggers by name, relation, function, timing / events and ENABLED, and no other
-- user trigger; (5) every B2 function: signature, owner = F4's owner, mode, pinned search_path, privilege class and
-- body fingerprint (all but this function's own body and catering_refund_notice_reversal_mail()'s [O2-15]); (6)
-- exactly one control row. The literals are written by scripts/sql-0362-literals.mjs and pinned by the harness.
create function public.catering_refund_notices_installed() returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  -- @@LITERALS-BEGIN@@
  c_columns constant text := 'c26ec09403238a114e0e5898b8a8314b';
  c_constraints constant text := 'e351f4a80daac317f567af44ecde8aa2';
  c_functions constant text := 'catering_refund_b2_ready():definer:private:4f27bc27024879dfc5093a1cc2a5c1ce;catering_refund_notice_address(text):invoker:private:080ef83ccdf9364999520e94edbdeff9;catering_refund_notice_baseline_batch():invoker:private:538f98ab381c3384212346362772b70b;catering_refund_notice_begin(integer, boolean):definer:worker:25cb4c229740954832548caafacc2436;catering_refund_notice_begin_io(uuid, uuid, uuid, text, text, jsonb, text, text, text, text):definer:worker:bc9941285d5265ee6445370fb808a7f7;catering_refund_notice_claim_wait():invoker:private:d647814c7a5c6cfeaf7d0c38dfcf4c95;catering_refund_notice_credential_held(uuid):definer:private:7882a458fc7631f840e8e974ee5d5ba6;catering_refund_notice_customer(uuid):definer:private:30dc4cb71acfaab9da29276724e235b0;catering_refund_notice_dated_ends():definer:private:e863a5f6eef4c5754581028cbe2cfd61;catering_refund_notice_decide(uuid, uuid, text, uuid, text):definer:worker:18ae4c359bbfcaf80ba28ee9eb5c1cad;catering_refund_notice_end(uuid, jsonb):definer:worker:f2715cb39a00cb4af626d3daa862f9b0;catering_refund_notice_fanout(text, integer, uuid[]):definer:private:a2151aec0e8cc3d6901fb6b01e525362;catering_refund_notice_fp(text):invoker:private:f4baca0998521cd20aa438495c015de2;catering_refund_notice_held_max():invoker:private:b20105c579ded8434f338122435e1e75;catering_refund_notice_hold():invoker:private:00dc839f1a8bd2690e0ad7c2a35aaef7;catering_refund_notice_holds(uuid):definer:private:d8e240b8d1080e5c50ef242f93275de3;catering_refund_notice_inventory():definer:worker:7877671f51a33b75935f6051914ea5e6;catering_refund_notice_io_cutoff():invoker:private:324852d3a66f22f04a712fb0336e570a;catering_refund_notice_margin():invoker:private:59997ae25f83398d3339223bcdf7f25e;catering_refund_notice_mode():definer:private:e68c861b8afa75aab0aa22fae8c8bfd2;catering_refund_notice_observe(integer):definer:worker:9188a1f17b72b25d96050946ad9af16e;catering_refund_notice_occurrences_guard_ins():invoker:private:6f6d1d246ce61257ae9f12660e27b2ea;catering_refund_notice_occurrences_guard_upd():invoker:private:d13425288d0df4ab5ca80c750911ce1b;catering_refund_notice_receipt_sentence(text):definer:private:c5d0b7566a7f8aee0e592cae25df1499;catering_refund_notice_recipient_row(text):invoker:private:059d39b1574faa316a9c4b8f394b09b5;catering_refund_notice_render(uuid):definer:private:1e1579f592f78017caf34b79a781fa0e;catering_refund_notice_reversal_mail():invoker:private:-;catering_refund_notice_settle(uuid, uuid, text, text, text):definer:worker:1e9d7c16d757f95893179128becb5b8f;catering_refund_notice_staff(uuid, text, text, uuid):definer:private:bddae5e3b8e4215800761427a2dfa287;catering_refund_notice_staff_ok(uuid, uuid):definer:private:bcefcc93d06d41e8853e884e66aed5f2;catering_refund_notice_status_class(text):invoker:private:f4ec07daff6e43639588537e1b6f5550;catering_refund_notice_status_edges():definer:private:69db657832a7930f80805488f820a5a2;catering_refund_notice_status_word(text):invoker:private:61ed7c2ca1234bac02097342a3df512d;catering_refund_notice_summary(uuid[]):definer:worker:4028fbc4f6d53e5b2795ef60f8aa4d27;catering_refund_notice_tells(text, text):invoker:private:45468d43bfd8c8bb62506ee25334806b;catering_refund_notice_timeout_age():invoker:private:d647814c7a5c6cfeaf7d0c38dfcf4c95;catering_refund_notice_timeout_evaluations():invoker:private:dcdbf073efd30bc0c47c017f48d8e205;catering_refund_notice_too_late():invoker:private:149b31b165ce0512260b832e8240a4a0;catering_refund_notice_unconfirmed_after():invoker:private:a8fd24e8fe30f72a88c1ee4ca75c6b92;catering_refund_notices_guard_ins():invoker:private:70ec3eacbbac2eba3b2c9998cb931e25;catering_refund_notices_guard_upd():invoker:private:279c17c43d7c03a17db7f92db652d0a3;catering_refund_notices_installed():definer:private:-;catering_refund_notices_set(boolean):definer:private:ab5615c5bf4f50bf5e468e19bdedc74d';
  -- @@LITERALS-END@@
  t text;
  r text;
  v text;
  v_owner oid;
begin
  -- (1) columns
  select md5(string_agg(c.table_name || '.' || c.column_name || ':' || c.data_type || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''),
                        '|' order by c.table_name, c.column_name))
    into v from information_schema.columns c
   where c.table_schema = 'public'
     and c.table_name in ('catering_refund_notice_control', 'catering_refund_notice_occurrences', 'catering_refund_notices');
  if v is distinct from c_columns then return false; end if;
  -- (2) constraints
  select md5(string_agg(k.conrelid::regclass::text || ':' || k.conname || ':' || k.contype::text || ':' || pg_get_constraintdef(k.oid)
                          || ':' || k.confdeltype::text || k.confupdtype::text || ':' || k.convalidated::text,
                        '|' order by k.conrelid::regclass::text, k.conname))
    into v from pg_constraint k
   where k.conrelid in ('public.catering_refund_notice_control'::regclass, 'public.catering_refund_notice_occurrences'::regclass,
                        'public.catering_refund_notices'::regclass)
     and k.contype <> 'n'; -- Postgres 18 also lists NOT NULL here (17 does not); (1) pins nullability on every version
  if v is distinct from c_constraints then return false; end if;
  -- (3) RLS, the four denials, no privilege
  foreach t in array array['catering_refund_notice_control', 'catering_refund_notice_occurrences', 'catering_refund_notices'] loop
    if not (select cl.relrowsecurity from pg_class cl where cl.oid = ('public.' || t)::regclass) then return false; end if;
    if (select coalesce(string_agg(po.polname::text || ':' || po.polcmd::text || ':' || coalesce(pg_get_expr(po.polqual, po.polrelid), '')
                                   || ':' || coalesce(pg_get_expr(po.polwithcheck, po.polrelid), ''), ',' order by po.polname::text), '')
          from pg_policy po where po.polrelid = ('public.' || t)::regclass)
       is distinct from t || '_no_user_delete:d:false:,' || t || '_no_user_insert:a::false,' || t || '_no_user_select:r:false:,'
                        || t || '_no_user_update:w:false:' then
      return false;
    end if;
    foreach r in array array['public', 'anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, 'public.' || t, 'SELECT') or has_table_privilege(r, 'public.' || t, 'INSERT')
         or has_table_privilege(r, 'public.' || t, 'UPDATE') or has_table_privilege(r, 'public.' || t, 'DELETE')
         or has_table_privilege(r, 'public.' || t, 'TRUNCATE') or has_table_privilege(r, 'public.' || t, 'REFERENCES')
         or has_table_privilege(r, 'public.' || t, 'TRIGGER')
         -- [FX-14] a COLUMN-level grant is a privilege too (has_table_privilege does not see it)
         or has_any_column_privilege(r, 'public.' || t, 'SELECT') or has_any_column_privilege(r, 'public.' || t, 'INSERT')
         or has_any_column_privilege(r, 'public.' || t, 'UPDATE') or has_any_column_privilege(r, 'public.' || t, 'REFERENCES') then
        return false;
      end if;
    end loop;
  end loop;
  -- (4) the four guard triggers, exactly, and no other user trigger
  if (select count(*) from pg_trigger tg
       where tg.tgrelid in ('public.catering_refund_notice_control'::regclass, 'public.catering_refund_notice_occurrences'::regclass,
                            'public.catering_refund_notices'::regclass) and not tg.tgisinternal) <> 4 then
    return false;
  end if;
  if (select count(*) from pg_trigger tg
       where not tg.tgisinternal and tg.tgenabled = 'O' and tg.tgattr::text = '' and tg.tgqual is null and tg.tgnargs = 0
         and ((tg.tgname = 'catering_refund_notice_occurrences_guard_ins' and tg.tgrelid = 'public.catering_refund_notice_occurrences'::regclass
               and tg.tgfoid = 'public.catering_refund_notice_occurrences_guard_ins()'::regprocedure and tg.tgtype = 7)
           or (tg.tgname = 'catering_refund_notice_occurrences_guard_upd' and tg.tgrelid = 'public.catering_refund_notice_occurrences'::regclass
               and tg.tgfoid = 'public.catering_refund_notice_occurrences_guard_upd()'::regprocedure and tg.tgtype = 27)
           or (tg.tgname = 'catering_refund_notices_guard_ins' and tg.tgrelid = 'public.catering_refund_notices'::regclass
               and tg.tgfoid = 'public.catering_refund_notices_guard_ins()'::regprocedure and tg.tgtype = 7)
           or (tg.tgname = 'catering_refund_notices_guard_upd' and tg.tgrelid = 'public.catering_refund_notices'::regclass
               and tg.tgfoid = 'public.catering_refund_notices_guard_upd()'::regprocedure and tg.tgtype = 27))) <> 4 then
    return false;
  end if;
  -- (5) the functions: owner = F4's owner; search_path pinned; the listing (signature, mode, class, body fingerprint)
  select g.proowner into v_owner from pg_proc g where g.oid = 'public.catering_refund_parts_ready()'::regprocedure;
  if exists (select 1 from pg_proc p
              where p.pronamespace = 'public'::regnamespace
                and (p.proname like 'catering\_refund\_notice%' or p.proname = 'catering_refund_b2_ready')
                and (p.proowner <> v_owner or p.proconfig is null or array_length(p.proconfig, 1) <> 1
                     or replace(p.proconfig[1], ' ', '') <> 'search_path=pg_catalog,public')) then
    return false;
  end if;
  select string_agg(x.line, ';' order by x.line) into v from (
    select p.proname || '(' || oidvectortypes(p.proargtypes) || '):' || case when p.prosecdef then 'definer' else 'invoker' end
           || ':' || case
                when not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee <> p.proowner) then 'private'
                when not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                  where a.grantee <> p.proowner and (a.grantee <> 'service_role'::regrole::oid or a.privilege_type <> 'EXECUTE' or a.is_grantable))
                 and has_function_privilege('service_role', p.oid, 'EXECUTE') then 'worker'
                else 'other' end
           || ':' || case when p.proname in ('catering_refund_notices_installed', 'catering_refund_notice_reversal_mail') then '-'
                          else md5(regexp_replace(p.prosrc, '[^\x21-\x7E]+', '', 'g')) end as line
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and (p.proname like 'catering\_refund\_notice%' or p.proname = 'catering_refund_b2_ready')) x;
  if v is distinct from c_functions then return false; end if;
  -- (6) exactly one control row
  if (select count(*) from public.catering_refund_notice_control) <> 1 then return false; end if;
  return true;
exception when others then
  return false;
end $$;

-- [B2-16] [DR-6] The B2 half of F4's gate: installed and intact AND notices recorded ON. Stable, MVCC, no lock [BB5].
create function public.catering_refund_b2_ready() returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  return coalesce(public.catering_refund_notices_installed()
                  and (select c.notices_on from public.catering_refund_notice_control c where c.id), false);
end $$;

-- ── THE operator statement [Y1] [AA1] [A-21]: select public.catering_refund_notices_set(true | false); ───
-- Owner only (no application role can execute it). A same-state call changes nothing and says so. ON records
-- on_since and writes the BASELINE of everything that exists (sightings with their status included) in this
-- transaction; OFF closes every new decision and every new send at once (the database row is the authority).
create function public.catering_refund_notices_set(p_on boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_now timestamptz;
  v_base jsonb := null;
  v_part jsonb;
  v_batches integer := 0;
  v_n bigint;
  v_pays uuid[];
begin
  if p_on is null then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  select * into c from public.catering_refund_notice_control x where x.id for update;
  if not found then raise exception 'notice_control_missing' using errcode = 'P0001'; end if;
  if c.notices_on = p_on then
    return jsonb_build_object('unchanged', true, 'notices_on', c.notices_on, 'on_since', c.on_since, 'transitions', c.transitions);
  end if;
  v_now := clock_timestamp();
  update public.catering_refund_notice_control x
     set notices_on = p_on, transitions = x.transitions + 1, transitioned_at = v_now,
         on_since = case when p_on then v_now else x.on_since end
   where x.id;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'notice_control_missing' using errcode = 'P0001'; end if;
  if p_on then
    -- [GG1] BEFORE any batch, the WHOLE baseline payment set (every payment a mirror row or a request names) FOR KEY
    -- SHARE, in ascending id, in ONE statement (after the control row: the ONE order). Every batch is held to that set,
    -- so no batch takes a payment lock out of order (a 0303 attach takes the payments of a quote ascending, FOR UPDATE).
    select array_agg(x.id order by x.id) into v_pays from (
      select m.payment_id as id from public.catering_refund_observed m
      union select r.payment_id from public.catering_refund_requests r) x;
    v_pays := coalesce(v_pays, '{}'::uuid[]);
    perform 1 from public.catering_payments p where p.id = any(v_pays) order by p.id for key share;
    -- [FX-12] the WHOLE baseline, in bounded batches inside this one statement: never a remainder left for the next
    -- live pass to treat as a change (more than 1,000 batches = refuse; nothing is recorded ON).
    v_base := jsonb_build_object('by_kind', '{}'::jsonb, 'overflow', 0);
    loop
      v_part := public.catering_refund_notice_fanout('set', public.catering_refund_notice_baseline_batch(), v_pays);
      v_batches := v_batches + 1;
      v_base := jsonb_build_object('overflow', v_part -> 'overflow', 'by_kind', (
        select coalesce(jsonb_object_agg(u.k, u.n), '{}'::jsonb) from (
          select e.key as k, sum(e.value::bigint) as n from (
            select key, value from jsonb_each_text(v_base -> 'by_kind')
            union all select key, value from jsonb_each_text(v_part -> 'by_kind')) e group by e.key) u));
      exit when coalesce((v_part ->> 'overflow')::bigint, 0) = 0;
      if v_batches >= 1000 then raise exception 'notice_baseline_incomplete' using errcode = 'P0001'; end if;
    end loop;
  end if;
  insert into public.audit_log (actor_id, actor_role, action, resource_table, resource_id, metadata, destructive)
    values (null, null, 'catering.refund.notices_switch', 'catering_refund_notice_control', null,
            jsonb_build_object('actor_context', 'operator', 'notices_on', p_on, 'transitions', c.transitions + 1,
                               'baseline', case when v_base is not null then v_base -> 'by_kind' end), true);
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'notice_audit_missing' using errcode = 'P0001'; end if;
  return jsonb_build_object('unchanged', false, 'transitions', c.transitions + 1, 'notices_on', p_on,
                            'on_since', case when p_on then v_now else c.on_since end,
                            'baseline', case when v_base is not null then v_base -> 'by_kind' end,
                            'baseline_overflow', case when v_base is not null then v_base -> 'overflow' end,
                            'baseline_batches', case when v_base is not null then v_batches end);
end $$;

-- ── Worker: the sweep-side sighting [AA2] [BB9] [BB7] ───────────────────────────────────────────────────
-- Called by B1's sweep route right after its reads, in the SAME pass. INSERT only: sightings (newest unseen first, at
-- most p_limit, the overflow counted) and what a sighting raises, with deliveries born by I1-I3. It decides nothing,
-- sends nothing, leases nothing and calls nothing outside the database. Counts only.
create function public.catering_refund_notice_observe(p_limit integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v jsonb;
  v_n bigint;
begin
  if not public.catering_refund_notices_installed() then return jsonb_build_object('result', 'install_drift'); end if;
  select * into c from public.catering_refund_notice_control x where x.id for update;
  if not c.notices_on then return jsonb_build_object('result', 'notices_off'); end if;
  v := public.catering_refund_notice_fanout('observe', least(greatest(coalesce(p_limit, 500), 1), 2000), null);
  update public.catering_refund_notice_control x
     set last_observe_at = clock_timestamp(),
         last_observe_counts = jsonb_build_object('sighted', v -> 'sighted', 'overflow', v -> 'overflow', 'occurrences', v -> 'occurrences')
   where x.id;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'notice_control_missing' using errcode = 'P0001'; end if;
  return jsonb_build_object('result', 'observed', 'sighted', v -> 'sighted', 'first_sightings', v -> 'first_sightings',
                            'overflow', v -> 'overflow', 'occurrences', v -> 'occurrences', 'live', v -> 'live',
                            'deliveries', v -> 'deliveries');
end $$;

-- ── Worker: one notices pass begins ─────────────────────────────────────────────────────────────────────
-- installed() false -> install_drift (nothing written). The control row FOR UPDATE; a live run lease -> busy. Then the
-- claim (330 s). OFF (or p_maintenance: the app's observation switch is off) -> the dated ends ONLY (table O), the
-- lease released, { claimed: false, reason, settled }. ON -> the scan (fan-out, status edges, dated ends), then the
-- due rows leased (FOR UPDATE SKIP LOCKED), each with its render inputs. READ work (a receipt past its hold, a decided
-- deferred receipt, a possibly-sent receipt) of a BUSY or PAUSED payment is not leased [AA6]; `new` and undecided rows
-- always are.
create function public.catering_refund_notice_begin(p_limit integer, p_maintenance boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_now timestamptz;
  v_claim uuid := gen_random_uuid();
  v_lease timestamptz;
  v_offer_at timestamptz;
  v_owed uuid[];
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_scan jsonb;
  v_edges jsonb;
  v_ends jsonb;
  v_ids uuid[];
  v_n bigint;
  v_rows jsonb;
  v_skipped bigint;
begin
  if not public.catering_refund_notices_installed() then return jsonb_build_object('claimed', false, 'reason', 'install_drift'); end if;
  select * into c from public.catering_refund_notice_control x where x.id for update;
  v_now := clock_timestamp();
  if c.lease_until is not null and c.lease_until > v_now then return jsonb_build_object('claimed', false, 'reason', 'busy'); end if;
  v_lease := v_now + interval '330 seconds';
  update public.catering_refund_notice_control x set lease_until = v_lease, last_claim_at = v_now, last_claim_id = v_claim where x.id;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'notice_control_missing' using errcode = 'P0001'; end if;
  if not c.notices_on or coalesce(p_maintenance, false) then
    v_ends := public.catering_refund_notice_dated_ends();
    -- [FX-7] what the dated ends settled while OFF / in maintenance, by state:reason, CUMULATIVE (the inventory shows it)
    update public.catering_refund_notice_control x set lease_until = null,
           off_settled_counts = (
             select coalesce(jsonb_object_agg(u.k, u.n), '{}'::jsonb) from (
               select e.key as k, sum(e.value::bigint) as n from (
                 select key, value from jsonb_each_text(x.off_settled_counts)
                 union all
                 select key, value from jsonb_each_text(jsonb_build_object(
                   'timeout:held_too_long', coalesce((v_ends ->> 'S3')::bigint, 0),
                   'too_late:-', coalesce((v_ends ->> 'S6')::bigint, 0) + coalesce((v_ends ->> 'S7')::bigint, 0),
                   'delivery_unknown:cutoff_reached', coalesce((v_ends ->> 'S8')::bigint, 0)))) e
               group by e.key having sum(e.value::bigint) > 0) u)
     where x.id and x.last_claim_id = v_claim;
    get diagnostics v_n = row_count;
    if v_n <> 1 then raise exception 'notice_control_missing' using errcode = 'P0001'; end if;
    return jsonb_build_object('claimed', false, 'reason', case when not c.notices_on then 'notices_not_recorded' else 'maintenance' end,
                              'settled', v_ends);
  end if;
  v_scan := public.catering_refund_notice_fanout('scan', 5000, null);
  v_edges := public.catering_refund_notice_status_edges();
  v_ends := public.catering_refund_notice_dated_ends();
  v_now := clock_timestamp();
  with due as (
    select d.id, d.kind, d.state, d.recipient_decided_at, d.payment_id, d.created_at
      from public.catering_refund_notices d
     where (d.lease_until is null or d.lease_until <= v_now)
       and (d.state = 'new'
            or d.state = 'deferred'
            or (d.state = 'scheduled' and (d.kind not in ('customer_receipt', 'customer_reversal') or d.send_not_before <= v_now))
            or (d.state = 'possibly_sent' and d.io_cutoff_at > v_now))),
  readwork as (
    select due.*, (due.kind in ('customer_receipt', 'customer_reversal') and due.state in ('scheduled', 'deferred', 'possibly_sent')
                   and (due.state <> 'deferred' or due.recipient_decided_at is not null)) as needs_read
      from due),
  ok as (
    select w.id, w.created_at from readwork w
     where not w.needs_read
        or not (exists (select 1 from public.catering_refund_payment_state s
                         where s.payment_id = w.payment_id and s.open_read_id is not null
                           and s.open_read_started_at > v_now - public.catering_refund_read_max_age())
                or exists (select 1 from public.catering_refund_requests r
                            where r.payment_id = w.payment_id and r.status = 'pending' and r.create_armed_at is null)
                or coalesce((select f.o_state = 'paused' from public.catering_refund_payment_figures(w.payment_id) f), true))),
  pick as (
    select d.id, d.created_at from public.catering_refund_notices d join ok on ok.id = d.id
     order by d.created_at, d.id limit v_limit
       for update of d skip locked)
  select array_agg(pick.id order by pick.created_at, pick.id), (select count(*) from readwork) - (select count(*) from ok)
    into v_ids, v_skipped from pick;
  if v_ids is not null then
    perform set_config('co_ops.refund_notice_step', 'lease', true);
    update public.catering_refund_notices d set lease_claim = v_claim, lease_until = v_lease where d.id = any(v_ids);
    get diagnostics v_n = row_count;
    if v_n <> cardinality(v_ids) then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    v_offer_at := clock_timestamp();
    select array_agg(d.id) into v_owed from public.catering_refund_notices d
     where d.id = any(v_ids) and d.delivery_owed and d.first_offered_at is null
       and d.lease_claim = v_claim and d.lease_until > v_offer_at;
    if v_owed is not null then
      perform set_config('co_ops.refund_notice_step', 'O', true);
      update public.catering_refund_notices d set first_offered_at = v_offer_at where d.id = any(v_owed);
      get diagnostics v_n = row_count;
      if v_n <> cardinality(v_owed) then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    end if;
    perform set_config('co_ops.refund_notice_step', '', true);
  end if;
  select coalesce(jsonb_agg(public.catering_refund_notice_render(x.id) order by x.ord), '[]'::jsonb) into v_rows
    from unnest(v_ids) with ordinality as x(id, ord);
  return jsonb_build_object('claimed', true, 'claim_id', v_claim, 'claimed_at', v_now, 'lease_until', v_lease,
                            'rows', v_rows,
                            'counts', jsonb_build_object('scan', v_scan - 'by_kind', 'edges', v_edges, 'ends', v_ends,
                                                         'leased', coalesce(array_length(v_ids, 1), 0), 'busy_skipped', v_skipped));
end $$;

-- ── Worker: decide one undecided row (D1-D8) ────────────────────────────────────────────────────────────
-- Locks: control row FOR SHARE -> the payment row FOR NO KEY UPDATE -> the notice row FOR UPDATE. The worker passes
-- the fingerprint AND the principal (payer customer id / staff user id) of the address it evaluated, and the env
-- outcome it evaluated ON that address (`open`, an allowlist / staff-switch reason, `deferred` for a lookup failure,
-- or `read_incomplete` (D7) for a decided row whose pre-send read did not end complete). Answers the resulting state,
-- or `recipient_moved` / `claim_lost` / `notices_off` / `install_drift` / `not_decidable` (no write).
create function public.catering_refund_notice_decide(p_notice uuid, p_claim uuid, p_evaluated_fp text, p_evaluated_principal uuid,
  p_env_outcome text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_pid uuid;
  d public.catering_refund_notices%rowtype;
  m public.catering_refund_observed%rowtype;
  cu record;
  v_now timestamptz;
  v_state text;
  v_reason text;
  v_addr text;
  v_fp text;
  v_n bigint;
  v_eval integer;
  v_first timestamptz;
  v_step text;
  v_class text;
  v_payer uuid;
begin
  if p_notice is null or p_claim is null then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  if p_env_outcome is null or p_env_outcome not in ('open', 'allowlist_closed', 'not_allowlisted', 'portal_allowlist', 'staff_email_off',
                                                     'deferred', 'read_incomplete') then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into c from public.catering_refund_notice_control x where x.id for share;
  if not public.catering_refund_notices_installed() then return jsonb_build_object('result', 'install_drift'); end if;
  select x.payment_id into v_pid from public.catering_refund_notices x where x.id = p_notice;
  if not found then return jsonb_build_object('result', 'claim_lost'); end if;
  perform 1 from public.catering_payments p where p.id = v_pid for no key update;
  select * into d from public.catering_refund_notices x where x.id = p_notice for update;
  v_now := clock_timestamp();
  if d.lease_claim is distinct from p_claim or d.lease_until is null or d.lease_until <= v_now then
    return jsonb_build_object('result', 'claim_lost');
  end if;
  if not c.notices_on then return jsonb_build_object('result', 'notices_off'); end if;
  if d.refund_id is not null then select * into m from public.catering_refund_observed x where x.refund_id = d.refund_id; end if;
  v_class := public.catering_refund_notice_status_class(m.status);

  -- D7: a DECIDED row whose pre-send read did not end complete: one evaluation (timeout by B2-13).
  if p_env_outcome = 'read_incomplete' then
    if not (d.state = 'scheduled' or (d.state = 'deferred' and d.recipient_decided_at is not null)) then
      return jsonb_build_object('result', 'not_decidable', 'state', d.state);
    end if;
    v_eval := d.evaluations + case when d.last_evaluation_claim is distinct from p_claim then 1 else 0 end;
    v_first := coalesce(d.first_evaluated_at, v_now);
    v_state := case when v_eval >= public.catering_refund_notice_timeout_evaluations()
                         and v_now >= v_first + public.catering_refund_notice_timeout_age() then 'timeout' else 'deferred' end;
    perform set_config('co_ops.refund_notice_step', 'D7', true);
    update public.catering_refund_notices x
       set state = v_state, reason = case when v_state = 'timeout' then 'evaluation_timeout' end,
           evaluations = v_eval, first_evaluated_at = v_first, last_evaluated_at = v_now, last_evaluation_claim = p_claim,
           settled_at = case when v_state = 'timeout' then v_now end
     where x.id = p_notice;
    get diagnostics v_n = row_count;
    perform set_config('co_ops.refund_notice_step', '', true);
    if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    return jsonb_build_object('result', 'decided', 'state', v_state, 'reason', case when v_state = 'timeout' then 'evaluation_timeout' end);
  end if;

  if not (d.state = 'new' or (d.state = 'deferred' and d.recipient_decided_at is null)) then
    return jsonb_build_object('result', 'not_decidable', 'state', d.state);
  end if;
  -- D8: the row's dated end (S7) has passed: re-checked under the lock [A3-8], on S7's own clock [HH1] (notices are ON here)
  if (case when d.delivery_owed then d.first_offered_at >= c.on_since
                  and d.first_offered_at + public.catering_refund_notice_too_late() <= v_now
           else d.created_at + public.catering_refund_notice_too_late() <= v_now end) then
    v_state := 'too_late'; v_reason := null; v_step := 'D8';
  elsif p_env_outcome = 'deferred' then
    v_eval := d.evaluations + case when d.last_evaluation_claim is distinct from p_claim then 1 else 0 end;
    v_first := coalesce(d.first_evaluated_at, v_now);
    if v_eval >= public.catering_refund_notice_timeout_evaluations() and v_now >= v_first + public.catering_refund_notice_timeout_age() then
      v_state := 'timeout'; v_reason := 'evaluation_timeout'; v_step := 'D3';
    else
      v_state := 'deferred'; v_reason := null; v_step := 'D2';
    end if;
    perform set_config('co_ops.refund_notice_step', v_step, true);
    update public.catering_refund_notices x
       set state = v_state, reason = v_reason, evaluations = v_eval, first_evaluated_at = v_first, last_evaluated_at = v_now,
           last_evaluation_claim = p_claim, settled_at = case when v_state = 'timeout' then v_now end
     where x.id = p_notice;
    get diagnostics v_n = row_count;
    perform set_config('co_ops.refund_notice_step', '', true);
    if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    return jsonb_build_object('result', 'decided', 'state', v_state, 'reason', v_reason);
  elsif d.kind in ('customer_receipt', 'customer_reversal') then
    -- [B2-10] customer: the payer (SQL, B2-8) -> the mode re-read -> the allowlists the worker evaluated
    select * into cu from public.catering_refund_notice_customer(d.payment_id);
    if cu.o_outcome <> 'ok' then
      v_state := 'suppressed'; v_reason := cu.o_outcome; v_step := 'D1';
    elsif cu.o_fp is distinct from p_evaluated_fp or cu.o_customer_id is distinct from p_evaluated_principal then
      -- D6 [AA4] [BB3]: the address or the payer moved between _begin and now: nothing frozen, not an evaluation
      return jsonb_build_object('result', 'recipient_moved');
    elsif public.catering_refund_notice_mode() <> 'live' then
      v_state := 'suppressed'; v_reason := 'email_off'; v_step := 'D1';
    elsif p_env_outcome <> 'open' then
      v_state := 'suppressed'; v_reason := p_env_outcome; v_step := 'D1';
      if v_reason = 'staff_email_off' then v_reason := 'allowlist_closed'; end if;
    elsif d.kind = 'customer_reversal' then
      -- the reserved path [O3-4]: no hold; sent only while the refund is failed / canceled
      v_step := 'D4';
      v_state := case when v_class = 'final_failure' then 'scheduled' else 'obsolete' end;
    else
      v_step := 'D4';
      v_state := case v_class when 'success' then 'scheduled' when 'final_failure' then 'withheld' else 'held' end;
      v_reason := case when v_state = 'withheld' then case when m.status = 'canceled' then 'refund_canceled' else 'refund_failed' end end;
      -- [HH2] never scheduled once B1 admitted a staff failure notice or a receipt of it was
      -- withheld, re-checked here under the payment lock (every writer of those rows takes it). Nothing is written: the
      -- ONE writer of the end is GG5's statement (the next sighting of `succeeded`), which ends this receipt `withheld` /
      -- `failure_notified` AND raises the recovery staff item, atomically.
      if v_state = 'scheduled' and (
           exists (select 1 from public.catering_refund_notices x
                    where x.refund_id = d.refund_id and x.kind = 'customer_receipt' and x.state = 'withheld')
           or exists (select 1 from public.catering_refund_notice_occurrences o
                       where o.refund_id = d.refund_id and o.kind = 'recovery_owed')) then
        return jsonb_build_object('result', 'not_decidable', 'state', d.state, 'why', 'recovery_pending');
      end if;
    end if;
    -- [FX-3] a customer email is only ever in `usd`: any other currency is withheld here (and again at begin_io)
    if v_step = 'D4' and v_state in ('scheduled', 'held') and m.currency is distinct from 'usd' then
      v_state := 'suppressed'; v_reason := 'currency_unsupported'; v_step := 'D1';
    end if;
    if v_step in ('D1', 'D4') and cu.o_outcome = 'ok' then
      v_addr := cu.o_address; v_fp := cu.o_fp; v_payer := cu.o_customer_id;
    end if;
  else
    -- staff: [GG3] the mailbox FIRST -> staff_ok + the address -> the mode re-read -> the staff switch -> the
    -- holds-predicate (2.6b)
    v_addr := public.catering_refund_notice_address((select u.email from public.users u where u.id = d.recipient_user_id));
    v_fp := public.catering_refund_notice_fp(v_addr);
    if v_addr is not null and exists (select 1 from public.catering_refund_notices x
                                       where x.occurrence_id = d.occurrence_id and x.id <> d.id and x.recipient_address = v_addr) then
      -- [FX-2] [GG3] another delivery of the SAME occurrence already froze this mailbox (an address handed over between
      -- two decisions): this row never freezes it, whatever the switches say (ahead of every D1). Decided under the
      -- payment lock, which every sibling's decide takes.
      v_step := 'D5'; v_state := 'obsolete'; v_reason := 'duplicate_destination'; v_addr := null; v_fp := null;
    elsif d.recipient_user_id is null or not public.catering_refund_notice_staff_ok(d.recipient_user_id,
         (select q.location_id from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id where p.id = d.payment_id))
       or v_addr is null then
      v_state := 'suppressed'; v_reason := 'recipient_unauthorized'; v_step := 'D1'; v_addr := null; v_fp := null;
    elsif v_fp is distinct from p_evaluated_fp or d.recipient_user_id is distinct from p_evaluated_principal then
      return jsonb_build_object('result', 'recipient_moved');
    elsif public.catering_refund_notice_mode() <> 'live' then
      v_state := 'suppressed'; v_reason := 'email_off'; v_step := 'D1';
    elsif p_env_outcome <> 'open' then
      v_state := 'suppressed'; v_reason := 'staff_email_off'; v_step := 'D1';
    else
      v_step := 'D5';
      v_state := case when public.catering_refund_notice_holds(d.occurrence_id) then 'scheduled' else 'obsolete' end;
      -- [GG4] a reversal notice whose refund is back to `succeeded` records why it is not needed
      if v_state = 'obsolete' and d.kind = 'staff_reversal' and m.status = 'succeeded' and exists (
           select 1 from public.catering_refund_notice_occurrences o
            where o.id = d.occurrence_id and public.catering_refund_notice_status_class(o.observed_status) <> 'success') then
        v_reason := 'recovered';
      end if;
    end if;
  end if;

  -- ONE update freezes the address, its fingerprint, the env outcome, the payer, the amount and the decision [AA4].
  perform set_config('co_ops.refund_notice_step', v_step, true);
  update public.catering_refund_notices x
     set state = v_state, reason = v_reason,
         recipient_address = v_addr, recipient_fp = v_fp,
         allowlist_outcome = case when v_addr is not null then p_env_outcome end,
         payer_customer_id = v_payer,
         recipient_decided_at = case when v_step in ('D1', 'D4', 'D5') then v_now end,
         amount_cents = case when v_step in ('D1', 'D4', 'D5') then m.amount_cents end,
         currency = case when v_step in ('D1', 'D4', 'D5') then m.currency end,
         first_success_seen_at = case when v_state = 'scheduled' and d.kind = 'customer_receipt' then v_now end,
         send_not_before = case when v_state = 'scheduled' and d.kind = 'customer_receipt'
                                  then v_now + public.catering_refund_notice_hold() + public.catering_refund_notice_margin()
                                when v_state = 'scheduled' and d.kind = 'customer_reversal' then v_now end,
         settled_at = case when v_state in ('suppressed', 'withheld', 'obsolete', 'too_late', 'timeout') then v_now end
   where x.id = p_notice;
  get diagnostics v_n = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);
  if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
  return jsonb_build_object('result', 'decided', 'state', v_state, 'reason', v_reason);
end $$;

-- ── Worker: admit ONE provider call, or say why not (B1-B7) [B2-5] [Y2] [A-1] [A-9] [AA4] [BB6] ──────────
-- Locks: control row FOR SHARE FIRST -> the payment row FOR NO KEY UPDATE -> the notice row FOR UPDATE; every value
-- below is read AFTER them. Receipts need p_read_token = a fresh complete B1 read of the CURRENT PaymentIntent that
-- retrieved this refund `succeeded`. p_envelope = { to, from, reply_to, subject, html, text } (the ONE `to`, no cc /
-- bcc); its fingerprint is computed HERE (sha256 of the jsonb text) and stored. Answers `go` (+ the frozen key and,
-- on a retry, the frozen envelope) or what it wrote, or claim_lost / notices_off / install_drift / rerender / no_call.
create function public.catering_refund_notice_begin_io(p_notice uuid, p_claim uuid, p_read_token uuid, p_env_outcome text,
  p_to text, p_envelope jsonb, p_from text, p_reply_to text, p_provider_fp text, p_sentence_key text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_pid uuid;
  d public.catering_refund_notices%rowtype;
  m public.catering_refund_observed%rowtype;
  s public.catering_refund_payment_state%rowtype;
  f record;
  cu record;
  v_pay record;
  v_now timestamptz;
  v_retry boolean;
  v_receipt boolean;
  v_class text;
  v_fail_state text;
  v_fail_reason text;
  v_eval integer;
  v_first timestamptz;
  v_n bigint;
  v_key text;
  v_efp text;
  v_shop uuid;
  v_expect_key text;
  v_reversal_status text;
  v_horizon integer;
  v_pre record;
  v_tell_to jsonb := '[]'::jsonb;
  v_tell_users uuid[];
  v_tell_ready boolean := false;
  v_tell_occ uuid;
begin
  if p_notice is null or p_claim is null then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  if p_env_outcome is null or p_env_outcome not in ('open', 'allowlist_closed', 'not_allowlisted', 'portal_allowlist', 'staff_email_off',
                                                     'deferred', 'read_incomplete') then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into c from public.catering_refund_notice_control x where x.id for share;
  if not public.catering_refund_notices_installed() then return jsonb_build_object('result', 'install_drift'); end if;
  select x.payment_id, x.kind, x.attempts, x.recipient_decided_at, x.payer_customer_id, x.recipient_fp, x.refund_id
    into v_pre from public.catering_refund_notices x where x.id = p_notice;
  if not found then return jsonb_build_object('result', 'claim_lost'); end if;
  v_pid := v_pre.payment_id;
  -- [GG6] a first-attempt receipt whose payer or address moved away from the frozen ones (MVCC pre-check, no lock) may
  -- end `recipient_changed` below, and its staff item is then recorded in THIS transaction: the item's staff recipients
  -- are resolved here and their users rows taken FOR KEY SHARE in ascending id, BEFORE the payment row (control ->
  -- users -> payment: the ONE order). A change first seen under the lock is deferred instead (see step 6).
  if v_pre.kind = 'customer_receipt' and v_pre.attempts = 0 and v_pre.recipient_decided_at is not null then
    select * into cu from public.catering_refund_notice_customer(v_pid);
    if cu.o_outcome = 'ok' and (cu.o_customer_id is distinct from v_pre.payer_customer_id or cu.o_fp is distinct from v_pre.recipient_fp) then
      select coalesce(jsonb_agg(jsonb_build_object('key', st.o_user_id::text, 'user_id', st.o_user_id, 'lang', st.o_language)
                                order by st.o_user_id), '[]'::jsonb)
        into v_tell_to from public.catering_refund_notice_staff(v_pid, 'staff_tell_customer', v_pre.refund_id, null) st;
      select array_agg((r ->> 'user_id')::uuid order by (r ->> 'user_id')::uuid) into v_tell_users from jsonb_array_elements(v_tell_to) r;
      if v_tell_users is not null then
        perform 1 from public.users u where u.id = any(v_tell_users) order by u.id for key share;
      end if;
      v_tell_ready := true;
    end if;
  end if;
  select p.id, p.provider_ref, q.location_id as shop into v_pay
    from public.catering_payments p left join public.catering_quotes q on q.id = p.quote_id where p.id = v_pid for no key update of p;
  select * into d from public.catering_refund_notices x where x.id = p_notice for update;
  v_now := clock_timestamp();
  -- 1. the lease, the authority, the install
  if d.lease_claim is distinct from p_claim or d.lease_until is null or d.lease_until <= v_now then
    return jsonb_build_object('result', 'claim_lost');
  end if;
  if not c.notices_on then return jsonb_build_object('result', 'notices_off'); end if;
  v_retry := d.state = 'possibly_sent';
  v_receipt := d.kind in ('customer_receipt', 'customer_reversal');
  if not v_retry and not (d.state = 'scheduled' or (d.state = 'deferred' and d.recipient_decided_at is not null)) then
    return jsonb_build_object('result', 'not_admissible', 'state', d.state);
  end if;
  if v_retry and d.io_cutoff_at <= v_now then
    return jsonb_build_object('result', 'no_call', 'why', 'cutoff');  -- S8 ends it, no I/O
  end if;
  -- B7: the first attempt's dated end, re-checked under the lock [A3-8], on S7's own clock [HH1] (notices are ON here)
  if not v_retry and ((v_receipt and d.send_not_before + public.catering_refund_notice_too_late() <= v_now)
                      or (not v_receipt
                          and case when d.delivery_owed then d.first_offered_at >= c.on_since
                                       and d.first_offered_at + public.catering_refund_notice_too_late() <= v_now
                                   else d.created_at + public.catering_refund_notice_too_late() <= v_now end)) then
    perform set_config('co_ops.refund_notice_step', 'B7', true);
    update public.catering_refund_notices x set state = 'too_late', settled_at = v_now where x.id = p_notice;
    get diagnostics v_n = row_count;
    perform set_config('co_ops.refund_notice_step', '', true);
    if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;  -- [Opus F8]
    return jsonb_build_object('result', 'too_late');
  end if;
  if d.refund_id is not null then select * into m from public.catering_refund_observed x where x.refund_id = d.refund_id; end if;
  v_class := public.catering_refund_notice_status_class(m.status);
  v_shop := v_pay.shop;

  -- Each failed check: a never-attempted row moves (v_fail_state / v_fail_reason); a possibly-sent row makes no call
  -- (gate closed, read not complete) or ends `delivery_unknown` (no longer allowed).
  -- 2. the house switch and the env outcome
  if public.catering_refund_notice_mode() <> 'live' or p_env_outcome is distinct from 'open' then
    if v_retry then return jsonb_build_object('result', 'no_call', 'why', 'gate_closed'); end if;
    if public.catering_refund_notice_mode() = 'live' and p_env_outcome in ('deferred', 'read_incomplete') then
      -- [FX-17] a TRANSIENT outcome (a lookup that failed, a read that did not end complete) is never terminal: one
      -- evaluation on the retry ladder (B2 deferred; B4 timeout by B2-13), inside the row's dated end
      v_eval := d.evaluations + case when d.last_evaluation_claim is distinct from p_claim then 1 else 0 end;
      v_first := coalesce(d.first_evaluated_at, v_now);
      if v_eval >= public.catering_refund_notice_timeout_evaluations() and v_now >= v_first + public.catering_refund_notice_timeout_age() then
        v_fail_state := 'timeout'; v_fail_reason := 'evaluation_timeout';
      else
        v_fail_state := 'deferred';
      end if;
    else
      -- a DEFINITE outcome: the house switch, an allowlist, the staff switch
      v_fail_state := 'suppressed';
      v_fail_reason := case when public.catering_refund_notice_mode() <> 'live' then 'email_off'
                            when v_receipt then case when p_env_outcome in ('allowlist_closed', 'not_allowlisted', 'portal_allowlist') then p_env_outcome else 'allowlist_closed' end
                            else 'staff_email_off' end;
    end if;
  end if;

  if v_fail_state is null and v_receipt then
    -- 3. F3: eligible AND known (not paused, never-read or dirty; PaymentIntent drift included)
    select * into f from public.catering_refund_payment_figures(v_pid);
    select * into s from public.catering_refund_payment_state x where x.payment_id = v_pid;
    if not coalesce(f.o_eligible, false) then
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      else v_fail_state := 'suppressed'; v_fail_reason := 'payment_ineligible'; end if;
    elsif not coalesce(f.o_known, false)
          -- 4. the read: this token, no newer read in flight, of the CURRENT PaymentIntent, fresh, begun after the hold
          or p_read_token is null or s.last_complete_read_token is distinct from p_read_token or s.open_read_id is not null
          or s.payment_intent_id is distinct from v_pay.provider_ref
          or s.last_complete_read_started_at < d.send_not_before
          or s.last_complete_read_started_at <= v_now - public.catering_refund_fresh_interval()
          -- 5. the refund was retrieved BY that read
          or m.payment_id is distinct from v_pid or m.read_started_at is distinct from s.last_complete_read_started_at then
      if v_retry then return jsonb_build_object('result', 'no_call', 'why', 'read_not_current'); end if;
      v_eval := d.evaluations + case when d.last_evaluation_claim is distinct from p_claim then 1 else 0 end;
      v_first := coalesce(d.first_evaluated_at, v_now);
      if v_eval >= public.catering_refund_notice_timeout_evaluations() and v_now >= v_first + public.catering_refund_notice_timeout_age() then
        v_fail_state := 'timeout'; v_fail_reason := 'evaluation_timeout';
      else
        v_fail_state := 'deferred';
      end if;
    elsif (d.kind = 'customer_receipt' and v_class <> 'success') or (d.kind = 'customer_reversal' and v_class <> 'final_failure') then
      -- 5. the status (table S)
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      elsif d.kind = 'customer_reversal' then v_fail_state := 'obsolete';
      elsif v_class = 'final_failure' then v_fail_state := 'withheld'; v_fail_reason := case when m.status = 'canceled' then 'refund_canceled' else 'refund_failed' end;
      else v_fail_state := 'held'; end if;
    elsif d.kind = 'customer_receipt' and (
            exists (select 1 from public.catering_refund_notices x
                     where x.refund_id = d.refund_id and x.kind = 'customer_receipt' and x.state = 'withheld')
            or exists (select 1 from public.catering_refund_notice_occurrences o
                        where o.refund_id = d.refund_id and o.kind = 'recovery_owed')) then
      -- [HH2] never admitted once B1 admitted a staff failure notice (or a receipt of it was withheld), re-checked under
      -- the payment lock: a first attempt is not written (GG5's statement ends it `withheld` / `failure_notified` with the
      -- recovery item); a same-key retry is no longer allowed (no customer email after a failure notice, Juan Q1)
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      else return jsonb_build_object('result', 'no_call', 'why', 'recovery_pending'); end if;
    elsif m.amount_cents is distinct from d.amount_cents or m.currency is distinct from d.currency then
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      else v_fail_state := 'suppressed'; v_fail_reason := 'refund_changed'; end if;
    elsif d.currency is distinct from 'usd' then
      -- [FX-3] a customer email is only ever in `usd` (decide withheld it already; this is the send gate's own check)
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      else v_fail_state := 'suppressed'; v_fail_reason := 'currency_unsupported'; end if;
    else
      -- 6. the payer NOW: ok, the frozen payer AND an address with the frozen fingerprint [A-2] [AA4] [BB3]
      select * into cu from public.catering_refund_notice_customer(v_pid);
      if cu.o_outcome <> 'ok' then
        if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
        else v_fail_state := 'suppressed'; v_fail_reason := cu.o_outcome; end if;
      elsif cu.o_customer_id is distinct from d.payer_customer_id or cu.o_fp is distinct from d.recipient_fp then
        if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
        elsif d.kind = 'customer_receipt' and not v_tell_ready then
          -- [GG6] the move appeared only under the lock (after the pre-check): the tell's users rows are not held, so this
          -- row is NOT ended here; one evaluation on the retry ladder (B2), and the next pass's pre-check locks them first
          v_eval := d.evaluations + case when d.last_evaluation_claim is distinct from p_claim then 1 else 0 end;
          v_first := coalesce(d.first_evaluated_at, v_now);
          v_fail_state := 'deferred';
        else v_fail_state := 'suppressed'; v_fail_reason := 'recipient_changed'; end if;
      end if;
    end if;
  elsif v_fail_state is null then
    -- staff: the holds-predicate, then staff_ok + the frozen fingerprint [Y4] [AA4]
    if not public.catering_refund_notice_holds(d.occurrence_id) then
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      else
        v_fail_state := 'obsolete';
        -- [GG4] a reversal notice whose refund is back to `succeeded` records why it is not needed
        if d.kind = 'staff_reversal' and m.status = 'succeeded' and exists (
             select 1 from public.catering_refund_notice_occurrences o
              where o.id = d.occurrence_id and public.catering_refund_notice_status_class(o.observed_status) <> 'success') then
          v_fail_reason := 'recovered';
        end if;
      end if;
    elsif not public.catering_refund_notice_staff_ok(d.recipient_user_id, v_shop)
          or public.catering_refund_notice_fp(public.catering_refund_notice_address(
               (select u.email from public.users u where u.id = d.recipient_user_id))) is distinct from d.recipient_fp then
      if v_retry then v_fail_state := 'delivery_unknown'; v_fail_reason := 'withdrawn_after_attempt';
      else v_fail_state := 'suppressed'; v_fail_reason := 'recipient_unauthorized'; end if;
    end if;
  end if;

  -- 8. a retry carries the frozen context: the sender, the reply-to and the provider fingerprint the worker would use
  --    NOW, then the frozen envelope itself [A-13]; 7. a first attempt's envelope is addressed to the frozen address
  --    and nothing else, and is the one the worker names [AA4]
  if v_fail_state is null and v_retry then
    if p_from is distinct from d.sent_from or p_reply_to is distinct from d.sent_reply_to or p_provider_fp is distinct from d.provider_fp then
      v_fail_state := 'delivery_unknown'; v_fail_reason := 'provider_context_changed';
    elsif p_envelope is distinct from d.envelope or p_to is distinct from d.sent_to then
      v_fail_state := 'delivery_unknown'; v_fail_reason := 'envelope_changed';
    end if;
  elsif v_fail_state is null then
    if p_to is distinct from d.recipient_address or p_envelope is null or jsonb_typeof(p_envelope) <> 'object'
       or (p_envelope ->> 'to') is distinct from d.recipient_address or p_envelope ? 'cc' or p_envelope ? 'bcc'
       or (p_envelope ->> 'from') is distinct from p_from or (p_envelope ->> 'reply_to') is distinct from p_reply_to
       or coalesce(p_provider_fp, '') !~ '^[0-9a-f]{16}$' or coalesce(p_from, '') = '' then
      return jsonb_build_object('result', 'rerender', 'why', 'envelope');
    end if;
  end if;
  -- [AA8] [BB6] the reversal's sentence, read under the payment lock the receipt's settle also takes
  if v_fail_state is null and not v_retry and d.kind = 'staff_reversal' then
    select o.observed_status into strict v_reversal_status from public.catering_refund_notice_occurrences o
     where o.id = d.occurrence_id;
    v_expect_key := public.catering_refund_notice_status_word(v_reversal_status)
                    || ':' || public.catering_refund_notice_receipt_sentence(d.refund_id);
    if p_sentence_key is distinct from v_expect_key then
      return jsonb_build_object('result', 'rerender', 'why', 'sentence', 'sentence_key', v_expect_key);
    end if;
  end if;

  if v_fail_state is not null then
    perform set_config('co_ops.refund_notice_step',
      case when v_retry then 'B6' when v_fail_state = 'deferred' then 'B2' when v_fail_state = 'timeout' then 'B4' else 'B3' end, true);
    update public.catering_refund_notices x
       set state = v_fail_state, reason = v_fail_reason,
           evaluations = case when v_fail_state in ('deferred', 'timeout') then v_eval else x.evaluations end,
           first_evaluated_at = case when v_fail_state in ('deferred', 'timeout') then v_first else x.first_evaluated_at end,
           last_evaluated_at = case when v_fail_state in ('deferred', 'timeout') then v_now else x.last_evaluated_at end,
           last_evaluation_claim = case when v_fail_state in ('deferred', 'timeout') then p_claim else x.last_evaluation_claim end,
           settled_at = case when v_fail_state in ('deferred', 'held') then x.settled_at else v_now end
     where x.id = p_notice;
    get diagnostics v_n = row_count;
    perform set_config('co_ops.refund_notice_step', '', true);
    if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    if v_fail_reason = 'recipient_changed' and d.kind = 'customer_receipt' then
      -- [GG6] [BB3] the staff item (`staff_tell_customer`) in the SAME transaction as the terminal decision: an OFF that
      -- commits before end cannot lose it. IT records the obligation for each frozen recipient. The first valid
      -- lease stamps the delivery clock. The mode is read in the delivery INSERT with the user/payment locks held.
      insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, payment_id, location_id, trigger_at)
        values ('staff_tell_customer', d.refund_id, 'live', d.refund_id, v_pid, v_shop, v_now)
        on conflict (kind, occurrence_key) do nothing
        returning id into v_tell_occ;
      get diagnostics v_n = row_count;
      if v_n = 1 then
        perform set_config('co_ops.refund_notice_step', 'IT', true);
        insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, payment_id, refund_id, request_id,
            recipient_user_id, language, policy_mode, policy_decided_at, delivery_owed, state, reason)
        select v_tell_occ, 'staff_tell_customer', r ->> 'key', v_pid, d.refund_id, null, (r ->> 'user_id')::uuid,
               coalesce(r ->> 'lang', 'en'), md.mode, clock_timestamp(), true,
               case when r ->> 'key' = 'none' then 'no_recipient' when md.mode = 'live' then 'new' else 'suppressed' end,
               case when r ->> 'key' <> 'none' and md.mode <> 'live' then 'email_off' end
          from jsonb_array_elements(case when jsonb_array_length(v_tell_to) = 0 then '[{"key": "none"}]'::jsonb else v_tell_to end) r
          cross join (select public.catering_refund_notice_mode() as mode) md
         order by r ->> 'key';
        get diagnostics v_n = row_count;
        perform set_config('co_ops.refund_notice_step', '', true);
        if v_n <> greatest(1, jsonb_array_length(v_tell_to)) then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
      end if;
    end if;
    return jsonb_build_object('result', v_fail_state, 'reason', v_fail_reason);
  end if;

  -- GO: B1 (the ONE admission; everything frozen) or B5 (a same-key retry)
  if v_retry then
    perform set_config('co_ops.refund_notice_step', 'B5', true);
    update public.catering_refund_notices x set attempts = x.attempts + 1 where x.id = p_notice;
    get diagnostics v_n = row_count;
    perform set_config('co_ops.refund_notice_step', '', true);
    if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    return jsonb_build_object('result', 'go', 'idempotency_key', d.idempotency_key, 'attempt', d.attempts + 1, 'envelope', d.envelope);
  end if;
  v_key := 'catering-refund-notice:' || d.id::text;
  v_efp := encode(sha256(convert_to(p_envelope::text, 'UTF8')), 'hex');
  perform set_config('co_ops.refund_notice_step', 'B1', true);
  update public.catering_refund_notices x
     set state = 'possibly_sent', attempts = 1, idempotency_key = v_key, envelope = p_envelope, envelope_fp = v_efp,
         sent_to = p_to, sent_from = p_from, sent_reply_to = p_reply_to, provider_fp = p_provider_fp,
         sentence_key = case when d.kind = 'staff_reversal' then p_sentence_key end,
         first_io_at = v_now, io_cutoff_at = v_now + public.catering_refund_notice_io_cutoff()
   where x.id = p_notice and x.state in ('scheduled', 'deferred') and x.attempts = 0;
  get diagnostics v_n = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);
  if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
  -- First admission and its horizon commit together, including when the provider subsequently refuses.
  if d.kind = 'staff_reversal' and public.catering_refund_notice_status_class(v_reversal_status) <> 'success' then
    select max(o.observed_seq) into v_horizon from public.catering_refund_notice_occurrences o
     where o.refund_id = d.refund_id and o.kind = 'refund_sighting';
    if v_horizon is null then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
    perform set_config('co_ops.refund_notice_step', 'RO', true);
    insert into public.catering_refund_notice_occurrences
        (kind, occurrence_key, decision, refund_id, payment_id, location_id, observed_seq, observed_status, observed_at, trigger_at)
      values ('recovery_owed', d.refund_id || '!' || v_horizon::text, 'live', d.refund_id, v_pid, v_shop,
              v_horizon, v_reversal_status, v_now, v_now)
      on conflict (kind, occurrence_key) do nothing;
    get diagnostics v_n = row_count;
    perform set_config('co_ops.refund_notice_step', '', true);
    if v_n = 0 and not exists (
         select 1 from public.catering_refund_notice_occurrences o
          where o.kind = 'recovery_owed' and o.refund_id = d.refund_id and o.payment_id = v_pid
            and o.observed_seq = v_horizon and o.decision = 'live') then
      raise exception 'refund_notice_write_defect' using errcode = 'P0001';
    end if;
  end if;
  return jsonb_build_object('result', 'go', 'idempotency_key', v_key, 'attempt', 1);
end $$;

-- ── Worker: record the provider's answer (T1) [B2-11]; ALLOWED while notices are OFF ────────────────────
-- Locks: control row FOR SHARE -> the payment row FOR NO KEY UPDATE [BB6] -> the notice row. p_outcome: accepted
-- (message id) | refused (a documented definite refusal on the FIRST attempt -> send_failed; on a later attempt the
-- row stays possibly_sent) | conflict (invalid_idempotent_request -> delivery_unknown / key_conflict) | uncertain (no
-- change). Inserts nothing: `_end` derives the tell in the same pass [FX-6]. The one lease exception: see the header
-- (claim id required, lease expiry not, so a true answer is never lost) [Opus F5].
create function public.catering_refund_notice_settle(p_notice uuid, p_claim uuid, p_outcome text, p_message_id text, p_error_code text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_pid uuid;
  d public.catering_refund_notices%rowtype;
  v_now timestamptz;
  v_state text;
  v_reason text;
  v_n bigint;
  v_code text := case when p_error_code ~ '^[a-z0-9_]{1,60}$' then p_error_code end;
begin
  if p_notice is null or p_claim is null or p_outcome is null or p_outcome not in ('accepted', 'refused', 'conflict', 'uncertain') then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  select * into c from public.catering_refund_notice_control x where x.id for share;
  select x.payment_id into v_pid from public.catering_refund_notices x where x.id = p_notice;
  if not found then return jsonb_build_object('result', 'claim_lost'); end if;
  perform 1 from public.catering_payments p where p.id = v_pid for no key update;
  select * into d from public.catering_refund_notices x where x.id = p_notice for update;
  v_now := clock_timestamp();
  if d.lease_claim is distinct from p_claim then return jsonb_build_object('result', 'claim_lost'); end if;
  if d.state <> 'possibly_sent' then return jsonb_build_object('result', 'not_open', 'state', d.state); end if;
  if p_outcome = 'accepted' then
    if coalesce(p_message_id, '') = '' or length(p_message_id) > 200 then raise exception 'invalid_request' using errcode = 'P0001'; end if;
    v_state := 'accepted';
  elsif p_outcome = 'refused' and d.attempts = 1 then
    v_state := 'send_failed';
  elsif p_outcome = 'conflict' then
    v_state := 'delivery_unknown'; v_reason := 'key_conflict';
  else
    return jsonb_build_object('result', 'unchanged', 'state', d.state);  -- uncertain, or a refusal on a later attempt
  end if;
  perform set_config('co_ops.refund_notice_step', 'T1', true);
  update public.catering_refund_notices x
     set state = v_state, reason = v_reason, settled_at = v_now,
         provider_message_id = case when v_state = 'accepted' then p_message_id end,
         last_error_code = case when v_state <> 'accepted' then v_code end
   where x.id = p_notice and x.state = 'possibly_sent';
  get diagnostics v_n = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);
  if v_n <> 1 then raise exception 'refund_notice_write_defect' using errcode = 'P0001'; end if;
  return jsonb_build_object('result', v_state, 'reason', v_reason);
end $$;

-- ── Worker: the pass ends ───────────────────────────────────────────────────────────────────────────────
-- The control row FOR UPDATE; then, while notices are ON and the install is intact, the TELLS of every receipt that
-- reached a YES terminal in this pass (the fan-out's `tells` mode: users -> payments FOR KEY SHARE before its inserts,
-- under the control row, before any delivery-row lock) [FX-6] [BB3]; only the run that holds the newest claim can stamp
-- (zero rows = `superseded`). Releases the run lease and every row lease of that claim. p_counts is stored only when it
-- is an object of numbers.
create function public.catering_refund_notice_end(p_claim uuid, p_counts jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_now timestamptz;
  v_n bigint;
  v_rows bigint := 0;
  v_tells jsonb := null;
begin
  if p_claim is null then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  select * into c from public.catering_refund_notice_control x where x.id for update;
  if c.notices_on and public.catering_refund_notices_installed() then
    v_tells := public.catering_refund_notice_fanout('tells', 5000, null);
  end if;
  v_now := clock_timestamp();
  update public.catering_refund_notice_control x
     set last_pass_ended_at = v_now, lease_until = null,
         last_pass_counts = case when jsonb_typeof(p_counts) = 'object'
                                      and not exists (select 1 from jsonb_each(p_counts) e where jsonb_typeof(e.value) <> 'number')
                                 then p_counts end
   where x.id and x.last_claim_id = p_claim;
  get diagnostics v_n = row_count;
  perform set_config('co_ops.refund_notice_step', 'lease', true);
  update public.catering_refund_notices d set lease_claim = null, lease_until = null where d.lease_claim = p_claim;
  get diagnostics v_rows = row_count;
  perform set_config('co_ops.refund_notice_step', '', true);
  if v_n <> 1 then return jsonb_build_object('result', 'superseded', 'released', v_rows, 'tells', coalesce(v_tells -> 'occurrences', '0'::jsonb)); end if;
  return jsonb_build_object('result', 'ended', 'ended_at', v_now, 'released', v_rows, 'tells', coalesce(v_tells -> 'occurrences', '0'::jsonb));
end $$;

-- ── Worker: the panel's read model (stable; no address, envelope or customer name) [B2-18] [A-20] ────────
-- For each quote (<= 50): its FAMILY's payments (coalesce(root_id, id), as F7 resolves them): per refund id the
-- receipt (state, reason, send_not_before, baseline or not, whether a tell was raised AND still stands: never once the
-- refund is failed / canceled [FX-13]); per request the staff rows' states; the family's coverage gaps (`no_recipient`
-- rows on its payments).
create function public.catering_refund_notice_summary(p_quote_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_out jsonb := '[]'::jsonb;
  v_quote uuid;
  v_root uuid;
  v_pays uuid[];
begin
  if p_quote_ids is null or coalesce(array_length(p_quote_ids, 1), 0) > 50 then
    raise exception 'invalid_request' using errcode = 'P0001';
  end if;
  foreach v_quote in array p_quote_ids loop
    select coalesce(q.root_id, q.id) into v_root from public.catering_quotes q where q.id = v_quote;
    if v_root is null then continue; end if;
    select array_agg(p.id) into v_pays from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id
     where coalesce(q.root_id, q.id) = v_root;
    v_out := v_out || jsonb_build_object(
      'quote_id', v_quote,
      'notices_on', (select c.notices_on from public.catering_refund_notice_control c where c.id),
      'refunds', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'refund_id', m.refund_id,
                 'baseline', exists (select 1 from public.catering_refund_notice_occurrences o
                                      where o.kind = 'customer_receipt' and o.occurrence_key = m.refund_id and o.decision = 'baseline'),
                 'receipt_state', d.state, 'receipt_reason', d.reason, 'send_not_before', d.send_not_before,
                 'settled_at', d.settled_at,
                 'tell', exists (select 1 from public.catering_refund_notice_occurrences o
                                  where o.kind = 'staff_tell_customer' and o.occurrence_key = m.refund_id)
                         and public.catering_refund_notice_status_class(m.status) <> 'final_failure')
                 order by m.stripe_created_at, m.refund_id)
          from public.catering_refund_observed m
          left join public.catering_refund_notices d on d.refund_id = m.refund_id and d.kind = 'customer_receipt'
         where m.payment_id = any(v_pays)), '[]'::jsonb),
      'staff', coalesce((
        select jsonb_agg(jsonb_build_object('kind', d.kind, 'request_id', d.request_id, 'refund_id', d.refund_id,
                                            'state', d.state, 'reason', d.reason) order by d.created_at, d.id)
          from public.catering_refund_notices d
         where d.payment_id = any(v_pays) and d.kind not in ('customer_receipt', 'customer_reversal')), '[]'::jsonb),
      'coverage_gaps', (select count(*) from public.catering_refund_notices d where d.payment_id = any(v_pays) and d.state = 'no_recipient'));
  end loop;
  return jsonb_build_object('quotes', v_out, 'generated_at', clock_timestamp());
end $$;

-- ── Worker: the inventory's read model (stable; ids and counts only) [B2-18] ───────────────────────────
create function public.catering_refund_notice_inventory() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  c public.catering_refund_notice_control%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  select * into c from public.catering_refund_notice_control x where x.id;
  return jsonb_build_object(
    'generated_at', v_now,
    'installed', public.catering_refund_notices_installed(),
    'control', jsonb_build_object('notices_on', c.notices_on, 'on_since', c.on_since, 'transitions', c.transitions,
                                  'transitioned_at', c.transitioned_at, 'lease_until', c.lease_until, 'last_claim_at', c.last_claim_at,
                                  'last_pass_ended_at', c.last_pass_ended_at, 'last_pass_counts', c.last_pass_counts,
                                  'last_observe_at', c.last_observe_at, 'last_observe_counts', c.last_observe_counts,
                                  'off_settled_counts', c.off_settled_counts),
    'by_kind_state', coalesce((select jsonb_object_agg(x.k, x.n) from (
                       select d.kind || ':' || d.state || ':' || coalesce(d.reason, '-') as k, count(*) as n
                         from public.catering_refund_notices d group by 1) x), '{}'::jsonb),
    'baseline_by_kind', coalesce((select jsonb_object_agg(x.kind, x.n) from (
                          select o.kind, count(*) as n from public.catering_refund_notice_occurrences o
                           where o.decision = 'baseline' and o.kind <> 'refund_sighting' group by o.kind) x), '{}'::jsonb),
    'sightings', (select count(*) from public.catering_refund_notice_occurrences o where o.kind = 'refund_sighting'),
    'unsighted_refunds', (select count(*) from public.catering_refund_observed m
                           where not exists (select 1 from public.catering_refund_notice_occurrences o
                                              where o.kind = 'refund_sighting' and o.refund_id = m.refund_id)),
    'oldest_due_at', (select min(coalesce(d.send_not_before, d.created_at)) from public.catering_refund_notices d
                       where d.state in ('new', 'deferred', 'scheduled')),
    'overdue_1h', (select count(*) from public.catering_refund_notices d
                    where d.state in ('new', 'deferred', 'scheduled') and coalesce(d.send_not_before, d.created_at) <= v_now - interval '1 hour'),
    'possibly_sent', (select count(*) from public.catering_refund_notices d where d.state = 'possibly_sent'),
    'oldest_possibly_sent_at', (select min(d.first_io_at) from public.catering_refund_notices d where d.state = 'possibly_sent'),
    'staff_not_sent', (select count(*) from public.catering_refund_notices d
                        where d.kind not in ('customer_receipt', 'customer_reversal') and d.state in ('send_failed', 'timeout', 'too_late')),
    'staff_withheld', (select count(*) from public.catering_refund_notices d
                        where d.kind not in ('customer_receipt', 'customer_reversal') and d.state in ('suppressed', 'no_recipient')),
    'staff_uncertain', (select count(*) from public.catering_refund_notices d
                         where d.kind not in ('customer_receipt', 'customer_reversal') and d.state = 'delivery_unknown'),
    'requests_released', (select count(*) from public.catering_refund_requests r where r.status = 'failed' and r.last_error_code = 'released_no_refund'),
    'requests_never_sent', (select count(*) from public.catering_refund_requests r where r.status = 'failed' and r.last_error_code = 'never_sent'),
    -- [FX-4] [GG4] BB1's narrowed sentence: a non-succeeded status back to succeeded before its staff notice was sent:
    -- not mailed, counted here FROM THE RECORDED REASON (every delivery of the notice obsolete, at least one `recovered`:
    -- the refund was `succeeded` again at the moment it went obsolete), never from the sighting sequence
    'reversals_obsoleted_by_recovery', (select count(*) from public.catering_refund_notice_occurrences o
                                         where o.kind = 'staff_reversal' and o.decision = 'live'
                                           and exists (select 1 from public.catering_refund_notices d
                                                        where d.occurrence_id = o.id and d.state = 'obsolete' and d.reason = 'recovered')
                                           and not exists (select 1 from public.catering_refund_notices d where d.occurrence_id = o.id and d.state <> 'obsolete')));
end $$;

-- ── Privileges: stated, never inherited ─────────────────────────────────────────────────────────────────
do $$
declare
  f text;
begin
  foreach f in array array[
    'catering_refund_notice_hold()', 'catering_refund_notice_margin()', 'catering_refund_notice_io_cutoff()',
    'catering_refund_notice_too_late()', 'catering_refund_notice_unconfirmed_after()', 'catering_refund_notice_claim_wait()',
    'catering_refund_notice_held_max()', 'catering_refund_notice_timeout_age()', 'catering_refund_notice_timeout_evaluations()',
    'catering_refund_notice_baseline_batch()',
    'catering_refund_notice_reversal_mail()', 'catering_refund_notice_status_class(text)', 'catering_refund_notice_status_word(text)',
    'catering_refund_notice_address(text)', 'catering_refund_notice_fp(text)', 'catering_refund_notice_mode()',
    'catering_refund_notice_staff_ok(uuid, uuid)', 'catering_refund_notice_customer(uuid)', 'catering_refund_notice_recipient_row(text)',
    'catering_refund_notice_staff(uuid, text, text, uuid)', 'catering_refund_notice_credential_held(uuid)',
    'catering_refund_notice_holds(uuid)', 'catering_refund_notice_receipt_sentence(text)', 'catering_refund_notice_tells(text, text)',
    'catering_refund_notice_fanout(text, integer, uuid[])', 'catering_refund_notice_status_edges()', 'catering_refund_notice_dated_ends()',
    'catering_refund_notice_render(uuid)',
    'catering_refund_notice_occurrences_guard_ins()', 'catering_refund_notice_occurrences_guard_upd()',
    'catering_refund_notices_guard_ins()', 'catering_refund_notices_guard_upd()',
    'catering_refund_notices_installed()', 'catering_refund_b2_ready()', 'catering_refund_notices_set(boolean)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
  end loop;
  foreach f in array array[
    'catering_refund_notice_observe(integer)', 'catering_refund_notice_begin(integer, boolean)',
    'catering_refund_notice_decide(uuid, uuid, text, uuid, text)',
    'catering_refund_notice_begin_io(uuid, uuid, uuid, text, text, jsonb, text, text, text, text)',
    'catering_refund_notice_settle(uuid, uuid, text, text, text)', 'catering_refund_notice_end(uuid, jsonb)',
    'catering_refund_notice_summary(uuid[])', 'catering_refund_notice_inventory()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ── Assertions (raise = nothing in this file is kept) ───────────────────────────────────────────────────
-- @@ASSERT-BEGIN@@
do $$
declare
  v_now_digest text;
  v_n bigint;
  f record;
begin
  if not public.catering_refund_notices_installed() then
    raise exception '0362: catering_refund_notices_installed() is not true after the apply';
  end if;
  if public.catering_refund_b2_ready() is distinct from false then
    raise exception '0362: catering_refund_b2_ready() did not answer false (notices must be recorded OFF at install)';
  end if;
  if public.catering_refund_parts_ready() is distinct from false then
    raise exception '0362: catering_refund_parts_ready() did not answer false';
  end if;
  if (select count(*) from public.catering_refund_notice_control x where not x.notices_on and x.transitions = 0) <> 1 then
    raise exception '0362: the control row is not exactly one row, OFF, with no transition';
  end if;
  -- [BB-1] nothing on main's or B1's tables moved, but for the three named NO ACTION foreign keys' internal triggers
  select md5(coalesce(string_agg(x.e, '|' order by x.e), '')) into v_now_digest from (
    select 'T:' || tg.tgrelid::regclass::text || ':' || tg.tgname || ':' || tg.tgtype::text || ':' || tg.tgfoid::regproc::text
           || ':' || tg.tgenabled::text as e
      from pg_trigger tg
     where tg.tgrelid in ('public.catering_payments'::regclass, 'public.users'::regclass, 'public.report_settings'::regclass,
                          'public.catering_refund_observed'::regclass, 'public.catering_refund_payment_state'::regclass,
                          'public.catering_refund_observation'::regclass, 'public.catering_refund_requests'::regclass)
       and not tg.tgisinternal
    union all
    select 'I:' || pg_get_indexdef(i.indexrelid) from pg_index i
     where i.indrelid in ('public.catering_payments'::regclass, 'public.users'::regclass, 'public.report_settings'::regclass,
                          'public.catering_refund_observed'::regclass, 'public.catering_refund_payment_state'::regclass,
                          'public.catering_refund_observation'::regclass, 'public.catering_refund_requests'::regclass)
    union all
    select 'C:' || c.conrelid::regclass::text || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) from pg_constraint c
     where c.conrelid in ('public.catering_payments'::regclass, 'public.users'::regclass, 'public.report_settings'::regclass,
                          'public.catering_refund_observed'::regclass, 'public.catering_refund_payment_state'::regclass,
                          'public.catering_refund_observation'::regclass, 'public.catering_refund_requests'::regclass)) x;
  if v_now_digest is distinct from current_setting('catering_refund_0362.before', true) then
    raise exception '0362: a user trigger, an index or a constraint ON one of main''s or B1''s tables changed in this file';
  end if;
  for f in select * from (values ('catering_refund_notice_occurrences_payment_fk'), ('catering_refund_notices_payment_fk'),
                                 ('catering_refund_notices_user_fk'), ('catering_refund_notices_occurrence_fk')) as x(c) loop
    if (select count(*) from pg_constraint k where k.conname = f.c and k.contype = 'f' and k.confdeltype = 'a' and k.confupdtype = 'a'
          and k.connamespace = 'public'::regnamespace) <> 1 then
      raise exception '0362: foreign key % is missing or is not NO ACTION', f.c;
    end if;
  end loop;
  select count(*) into v_n from pg_trigger tg
   where tg.tgrelid in ('public.catering_payments'::regclass, 'public.users'::regclass) and tg.tgisinternal
     and not (tg.oid::text = any(string_to_array(current_setting('catering_refund_0362.before_internal', true), ',')));
  if v_n <> 6 then
    raise exception '0362: expected 6 new internal foreign-key triggers on catering_payments and users, found %', v_n;
  end if;
end $$;
-- @@ASSERT-END@@

commit;
