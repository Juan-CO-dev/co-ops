-- Catering daily digest. Authored 2026-11-29. NOT APPLIED. CC/Juan gate.
-- APPLIED TO SIM 2026-11-30 UTC (schema_migrations version 20261130051602, name '0364_catering_refund_digest')
-- APPLIED TO PROD 2026-11-30 UTC (schema_migrations version 20261130081651, name '0364_catering_refund_digest')
-- Requires 0333, 0359 and 0362 round 4. 0363 is independent.
begin;

-- CREATE (without OR REPLACE) refuses collisions. The final assertion rolls back
-- the entire install if the accepted dependencies, owner, ACL or bodies differ.
create function public.catering_refund_digest_facts(
  p_start timestamptz, p_end timestamptz, p_as_of timestamptz, p_scope uuid[]
) returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $facts$
declare
  result jsonb;
begin
  if (select md5(replace(p.prosrc, chr(13), '')) from pg_proc p
      where p.oid = to_regprocedure('public.catering_refund_b3_ready()'))
      is distinct from '63b83de99b1d29e49a7729d9f8bc88bf' or public.catering_refund_b3_ready() is not true then
    return jsonb_build_object('result', 'refund_digest_not_installed');
  end if;
  if p_scope is null or coalesce(array_ndims(p_scope), 1) <> 1
     or p_start is null or p_end is null or p_as_of is null
     or not isfinite(p_start) or not isfinite(p_end) or not isfinite(p_as_of)
     or p_as_of < p_end or p_as_of > statement_timestamp()
     or (p_start at time zone 'America/New_York')::time <> time '00:00'
     or (p_end at time zone 'America/New_York') <> (p_start at time zone 'America/New_York') + interval '1 day'
     or exists (select from unnest(p_scope) s where s is not null and not exists
                (select from public.locations l where l.id = s)) then
    return jsonb_build_object('result', 'refund_digest_invalid_arguments');
  end if;

  with shops as (select distinct unnest(p_scope) as location_id),
  scoped_payments as (
    select p.id as payment_id, q.location_id, p.status, p.provider_session_id
    from public.catering_payments p join public.catering_quotes q on q.id = p.quote_id
    where array_position(p_scope, q.location_id) is not null
  ), day_payments as (
    select distinct e.payment_id from public.catering_payment_refund_events e
    join scoped_payments using (payment_id)
    where e.refunded_at >= p_start and e.refunded_at < p_end and e.recorded_at <= p_as_of
  ), legacy_history as (
    select e.*, lag(e.cumulative_refunded_cents, 1, 0::bigint) over (
      partition by e.payment_id order by e.cumulative_refunded_cents,
      date_trunc('milliseconds', e.refunded_at), e.stripe_event_id collate "C"
    ) as previous_cents
    from public.catering_payment_refund_events e join day_payments using (payment_id)
    where e.recorded_at <= p_as_of
  ), legacy_deltas as (
    select p.location_id, e.stripe_event_id, e.refunded_at_approximate,
           e.cumulative_refunded_cents - e.previous_cents as amount_cents
    from legacy_history e join scoped_payments p using (payment_id)
    where e.refunded_at >= p_start and e.refunded_at < p_end
  ), money as (
    select location_id, count(*) as events, sum(amount_cents) as cents,
           count(*) filter (where refunded_at_approximate) as approximate
    from legacy_deltas where amount_cents > 0 group by location_id
  ), mirror as (
    select p.location_id, m.payment_id, m.refund_id, m.status, m.first_seen_at, m.stripe_created_at,
           coalesce(m.status_changed_at, m.first_seen_at) as edge_at, m.meta_request_id
    from public.catering_refund_observed m join scoped_payments p using (payment_id)
  ), occurrences as (
    -- The current quote owns attribution. Empty or inconsistent occurrence shops
    -- only contribute scoped coverage, never evidence for a refund or its notice.
    select o.id, o.kind, o.decision, o.payment_id, o.refund_id, o.observed_seq,
           o.observed_status, o.observed_at, o.created_at, p.location_id,
           o.location_id is not null and o.location_id = p.location_id as agreed
    from scoped_payments p join public.catering_refund_notice_occurrences o using (payment_id)
  ), scoped_occurrences as (
    select * from occurrences where agreed
  ), sightings as (
    select o.*, row_number() over history as ordinal,
           lag(observed_status) over history as prior,
           bool_or(observed_status = 'succeeded') over prior_history as had_success,
           bool_or(observed_status in ('requires_action','failed','canceled')) over prior_history as had_issue
    from scoped_occurrences o where kind = 'refund_sighting'
    window history as (partition by payment_id, refund_id order by observed_seq),
           prior_history as (history rows between unbounded preceding and 1 preceding)
  ), edges as (
    -- Daily edges use their observed time. The current-status comparison below
    -- includes later committed sightings through the same snapshot as the mirror.
    select * from sightings where ordinal = 1 or observed_status is distinct from prior
  ), latest as (
    select distinct on (payment_id, refund_id) * from edges
    order by payment_id, refund_id, observed_seq desc
  ), candidates as (
    select e.payment_id, e.refund_id, e.location_id, e.observed_status as status,
           e.observed_at as at, e.had_success, e.had_issue
    from edges e left join mirror m using (payment_id, refund_id)
    left join latest l using (payment_id, refund_id)
    where e.decision = 'live' and e.observed_at >= p_start and e.observed_at < p_end
      -- A delayed notice observation of the same current failed episode cannot
      -- create another dated failure on the next reporting day.
      and (e.observed_status in ('failed','canceled') and e.id = l.id
               and m.status is not distinct from e.observed_status and m.edge_at < e.observed_at) is not true
    union all
    select m.payment_id, m.refund_id, m.location_id, m.status, m.edge_at, false, false
    from mirror m where m.status in ('failed','canceled') and m.edge_at >= p_start and m.edge_at < p_end
  ), dated as (
    select distinct on (payment_id, refund_id) * from candidates
    order by payment_id, refund_id, at desc
  ), statuses as (
    select d.location_id, d.refund_id as item, case
      when m.refund_id is null or d.status is distinct from m.status then 'check_current_status'
      when d.status in ('failed','canceled') then
        case when exists (select from mirror other where other.payment_id = d.payment_id
                     and other.refund_id <> d.refund_id and other.status = 'succeeded'
                     and other.stripe_created_at > m.stripe_created_at)
             then d.status || '_same_order_success' else d.status end
      when l.observed_status is distinct from m.status then 'check_current_status'
      when d.status = 'succeeded' and d.had_issue then 'recovered'
      when d.status = 'succeeded' and not coalesce(d.had_success, false) then 'first_observed_success'
      when d.status in ('pending','requires_action') then d.status
      when d.status is distinct from 'succeeded' then 'check_current_status'
      end as kind
    from dated d left join mirror m using (payment_id, refund_id)
    left join latest l using (payment_id, refund_id)
  ), deliveries as (
    select o.location_id, o.id, o.refund_id, d.kind, d.state, d.reason, d.delivery_owed,
           d.first_offered_at, coalesce(d.settled_at, d.created_at) as decision_at
    from scoped_occurrences o join public.catering_refund_notices d on
      d.occurrence_id = o.id and d.payment_id = o.payment_id and d.kind = o.kind
      and d.refund_id is not distinct from o.refund_id
  ), items as (
    select location_id, item, kind from statuses
    union all
    select m.location_id, m.refund_id, case when m.status = 'succeeded' then 'mirror_discovery_succeeded'
                                         else 'mirror_discovery' end from mirror m
    where m.first_seen_at >= p_start and m.first_seen_at < p_end
      and not exists (select from latest l where l.payment_id = m.payment_id and l.refund_id = m.refund_id)
      and not exists (select from dated d where d.payment_id = m.payment_id and d.refund_id = m.refund_id)
    union all
    select m.location_id, m.refund_id, case m.status when 'pending' then 'current_pending'
      when 'requires_action' then 'current_requires_action' else 'current_status_unknown' end
    from mirror m where (m.status is null or m.status not in ('succeeded','failed','canceled'))
      and not exists (select from dated d where d.payment_id = m.payment_id and d.refund_id = m.refund_id
                      and d.status is not distinct from m.status)
    union all
    select location_id, id::text, 'attribution_unproven' from occurrences
    where agreed is not true
    union all
    select p.location_id, r.id::text, case when r.create_armed_at is null then 'reserved_not_sent'
                                           else 'verification_unresolved' end
    from scoped_payments p join public.catering_refund_requests r using (payment_id) where r.status = 'pending'
    union all
    select location_id, payment_id::text, 'void_checkout_coverage' from scoped_payments
    where status = 'void' and provider_session_id is not null
    union all
    select m.location_id, m.refund_id, case when c.kind = 'released' and r.last_error_code = 'released_no_refund'
                                            then 'late_after_release' else 'possible_duplicate' end
    from (select distinct payment_id from mirror where meta_request_id is not null) p
    cross join lateral public.catering_refund_claims(p.payment_id) c
    join mirror m on m.payment_id = p.payment_id and m.refund_id = c.refund_id
    left join public.catering_refund_requests r on r.payment_id = p.payment_id and r.id = m.meta_request_id
    where c.kind in ('duplicate','ambiguous','released')
    union all
    select o.location_id, o.id::text, case when m.status = 'succeeded' and m.stripe_created_at >= p_start and m.stripe_created_at < p_end
        and exists (select from public.catering_refund_requests r where r.payment_id = o.payment_id
                    and r.stripe_refund_id = o.refund_id and r.create_armed_at is not null)
        then 'baseline_receipt' else 'baseline_receipt_coverage' end
    from scoped_occurrences o left join mirror m using (payment_id, refund_id)
    where o.kind = 'customer_receipt' and o.decision = 'baseline' and o.created_at >= p_start and o.created_at < p_end
    union all
    select location_id, id::text, case
      when state in ('timeout','too_late') then 'notice_timeout'
      when kind = 'customer_receipt' and state = 'suppressed' and reason = 'recipient_changed' then 'changed_address'
      when kind = 'customer_receipt' and state = 'suppressed' and reason = 'payer_mismatch' then 'payer_mismatch'
      when kind = 'customer_receipt' and state = 'withheld' and reason = 'failure_notified' then 'withheld_receipt'
      when state = 'delivery_unknown' then 'unknown_delivery'
      when starts_with(kind,'staff_') and state = 'no_recipient' then 'missing_staff_coverage'
      when starts_with(kind,'staff_') and state = 'send_failed' then 'staff_send_failed'
      when starts_with(kind,'staff_') and state = 'suppressed' then 'staff_suppressed'
      end
    from deliveries where decision_at >= p_start and decision_at < p_end
    union all
    select location_id, id::text, 'possibly_sent' from deliveries where state = 'possibly_sent'
    union all
    select location_id, id::text, case when first_offered_at is null then 'delivery_owed_unoffered'
                                      else 'delivery_owed_offered' end from deliveries
    where delivery_owed and state in ('new','held','scheduled','deferred','possibly_sent')
    union all
    select location_id, id::text, 'obsolete_reversal_recovered' from deliveries
    where kind = 'staff_reversal' group by location_id, id
    having bool_and(state = 'obsolete') and bool_or(reason = 'recovered')
       and max(decision_at) >= p_start and max(decision_at) < p_end
    union all
    select o.location_id, o.refund_id, 'recovery_owed' from scoped_occurrences o
    where o.kind = 'recovery_owed' and not exists (
      select from scoped_occurrences r where r.payment_id = o.payment_id and r.refund_id = o.refund_id
        and r.kind = 'staff_reversal' and r.decision = 'live' and r.observed_status = 'succeeded'
        and r.observed_seq > o.observed_seq
        and exists (select from deliveries d where d.id = r.id and d.state <> 'obsolete')
        and not exists (select from deliveries d where d.id = r.id and d.state = 'obsolete'
                        and d.reason is distinct from 'duplicate_destination'))
  ), groups as (
    select location_id, kind, count(distinct item) as n from items where kind is not null group by location_id, kind
  )
  select jsonb_build_object('version', 2, 'source', 'charge_events', 'checkedAt', statement_timestamp(),
    'coverage', jsonb_build_object('observation', case when not b.observe_on then 'paused'
      when b.last_claim_at > statement_timestamp() - public.catering_refund_liveness_interval() then 'active'
      else 'limited' end, 'noticesOn', n.notices_on), 'shops', (
    select coalesce(jsonb_agg(jsonb_build_object('locationId', s.location_id,
      'chargeEventCount', coalesce(m.events,0), 'chargeEventCents', coalesce(m.cents,0),
      'approximateDateCount', coalesce(m.approximate,0), 'issues', (
        select coalesce(jsonb_agg(jsonb_build_object('kind', g.kind, 'count', g.n) order by g.kind),'[]'::jsonb)
        from groups g where g.location_id is not distinct from s.location_id)) order by s.location_id),'[]'::jsonb)
    from shops s left join money m on m.location_id is not distinct from s.location_id))
  into strict result from public.catering_refund_observation b cross join public.catering_refund_notice_control n
  where b.id and n.id;
  return result;
exception when undefined_table or undefined_column or undefined_function or datatype_mismatch
            or insufficient_privilege or no_data_found then
  return jsonb_build_object('result', 'refund_digest_not_installed');
end
$facts$;

revoke all on function public.catering_refund_digest_facts(timestamptz,timestamptz,timestamptz,uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.catering_refund_digest_facts(timestamptz,timestamptz,timestamptz,uuid[]) to service_role;

create function public.catering_refund_b3_ready() returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public as $ready$
declare
  signatures constant text[] := array[
    'catering_refund_digest_facts(timestamptz,timestamptz,timestamptz,uuid[])',
    'catering_refund_b3_ready()', 'catering_refund_notices_installed()',
    'catering_refund_claims(uuid)', 'catering_refund_liveness_interval()', 'catering_refund_parts_ready()'
  ];
  pins constant text[] := array['4db11c62d27a06c1deacc5fd0562a670', null, '6a409dff53da3e69a5ed15f10ddbb9e2', 'e1e50641c2424d6bb0f26eba7bf7eedc', 'cceacb7f6caa008371e82f5ba3565026', '5c042757dd95c21d8d8475d43bbf650b'];
  owner_id oid := (select proowner from pg_proc where oid = to_regprocedure('public.catering_refund_parts_ready()'));
  f pg_proc;
  body text;
begin
  for i in 1..cardinality(signatures) loop
    select * into f from pg_proc where oid = to_regprocedure('public.' || signatures[i]);
    if not found or f.proowner <> owner_id or f.proconfig is distinct from array['search_path=pg_catalog, public'] then
      return false;
    end if;
    if exists (select from aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a
       where a.grantee <> owner_id and (i <> 1 or a.grantee <> 'service_role'::regrole
              or a.privilege_type <> 'EXECUTE' or a.is_grantable))
       or has_function_privilege('authenticated', f.oid, 'EXECUTE')
       or has_function_privilege('anon', f.oid, 'EXECUTE') or has_function_privilege('service_role', f.oid, 'EXECUTE') <> (i = 1) then return false; end if;
    if f.prosecdef <> (i <> 5) or f.provolatile <> (case when i = 5 then 'i'::"char" else 's'::"char" end)
       or f.proretset <> (i = 4) then return false; end if;
    if i in (1,2) and (not f.prosecdef or f.provolatile <> 's' or f.proretset
       or f.prorettype <> case i when 1 then 'jsonb'::regtype else 'boolean'::regtype end) then return false; end if;
    body := replace(f.prosrc, chr(13), '');
    if i = 1 then
      -- The reader authenticates this checker. Mask just that reciprocal pin.
      body := regexp_replace(body, 'is distinct from ''[0-9a-f]{32}'' or public.catering_refund_b3_ready',
                             'is distinct from ''READY_BODY_PIN'' or public.catering_refund_b3_ready');
    end if;
    if pins[i] is not null and md5(body) <> pins[i] then return false; end if;
  end loop;
  -- B2 checks its three relations itself. Pin the column types used directly
  -- and by the B1 claims reader, including on an empty installation.
  if exists (
    select from (values
      ('locations','uuid','id'),
      ('catering_quotes','uuid','id location_id'),
      ('catering_payments','uuid','id quote_id'), ('catering_payments','text','status provider_session_id'),
      ('catering_payment_refund_events','uuid','payment_id'), ('catering_payment_refund_events','text','stripe_event_id'),
      ('catering_payment_refund_events','bigint','cumulative_refunded_cents'),
      ('catering_payment_refund_events','timestamptz','refunded_at recorded_at'),
      ('catering_payment_refund_events','boolean','refunded_at_approximate'),
      ('catering_refund_observed','uuid','payment_id meta_request_id request_id'),
      ('catering_refund_observed','text','refund_id status currency charge_id payment_intent_id'),
      ('catering_refund_observed','timestamptz','first_seen_at stripe_created_at status_changed_at read_started_at'),
      ('catering_refund_observed','bigint','amount_cents'),
      ('catering_refund_observation','boolean','id observe_on'), ('catering_refund_observation','timestamptz','last_claim_at'),
      ('catering_refund_requests','uuid','id payment_id'), ('catering_refund_requests','bigint','amount_cents'),
      ('catering_refund_requests','text','status stripe_refund_id last_error_code arm_payment_intent'),
      ('catering_refund_requests','timestamptz','create_armed_at'),
      ('catering_refund_payment_state','uuid','payment_id'), ('catering_refund_payment_state','text','currency charge_id'),
      ('catering_refund_payment_state','timestamptz','last_complete_read_started_at')
    ) deps(tbl, typ, cols) cross join lateral unnest(string_to_array(deps.cols, ' ')) col
    where not exists (select from pg_attribute a where a.attrelid = to_regclass('public.' || deps.tbl)
      and a.attname = col and not a.attisdropped and a.atttypid = deps.typ::regtype)
  ) then return false; end if;
  if exists (
    select from (values ('catering_payment_refund_events','stripe_event_id'), ('catering_refund_observed','refund_id'),
                        ('catering_payments','id'), ('catering_quotes','id'), ('catering_refund_requests','id'),
                        ('catering_refund_observation','id'), ('catering_refund_payment_state','payment_id')) dep(tbl,col)
    where not exists (select from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attname = dep.col
      where k.conrelid = to_regclass('public.' || dep.tbl) and k.contype = 'p' and k.convalidated
        and k.conkey = array[a.attnum])
  ) then return false; end if;
  return public.catering_refund_notices_installed() is true;
exception when others then
  return false;
end
$ready$;
revoke all on function public.catering_refund_b3_ready() from public, anon, authenticated, service_role;

do $install$
declare
  yesterday timestamptz := date_trunc('day', statement_timestamp() at time zone 'America/New_York') at time zone 'America/New_York';
begin
  if not public.catering_refund_b3_ready() or not public.catering_refund_notices_installed() then
    raise exception 'refund_digest_incompatible_install';
  end if;
  -- Plan and execute the actual read, checking referenced columns and operators in the same transaction.
  if public.catering_refund_digest_facts(
      ((yesterday at time zone 'America/New_York') - interval '1 day') at time zone 'America/New_York',
      yesterday, statement_timestamp(), '{}'::uuid[])->>'version' is distinct from '2' then
    raise exception 'refund_digest_invalid_contract';
  end if;
end
$install$;
commit;
