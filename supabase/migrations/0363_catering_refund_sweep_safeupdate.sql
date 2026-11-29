-- Migration 0363_catering_refund_sweep_safeupdate
-- AUTHORED 2026-11-29 (hotfix 0363, CO CC Opus lead, for CC). NOT YET APPLIED -- GATE CC/JUAN: sim first, then prod on Juan's word.
-- APPLIED TO SIM 2026-11-29 UTC (schema_migrations version 20261129192006, name '0363_catering_refund_sweep_safeupdate')
-- APPLIED TO PROD 2026-11-29 UTC (schema_migrations version 20261129230656, name '0363_catering_refund_sweep_safeupdate')
-- WHY. In prod (2026-11-29, CATERING_REFUNDS_OBSERVE=1, observation recorded ON) every sweep run failed with
--   cron.failure `sweep_failed`: the sweep's ONE claim, `catering_refund_sweep_begin` (0359 F13), called through
--   PostgREST as service_role, raised 21000 "UPDATE requires a WHERE clause". Supabase loads pg-safeupdate for API
--   (PostgREST) requests, and it refuses an UPDATE or DELETE that has no WHERE clause -- also inside a SECURITY DEFINER
--   function the request called. On a RESUMED claim (the first claim, a claim 60 minutes old or more, or a transition
--   since the last claim) F13 stamps every state row dirty with `update ... set dirty_since = greatest(...)` and no
--   WHERE (0359 line 1884). The SQL editor and direct connections (the PGlite harness, the sim lock check) do not load
--   pg-safeupdate, so the same call succeeded there and no test ever went through the REST path.
-- WHAT. Both 0359 functions that hold that statement are re-emitted FROM 0359 (AGENTS.md, refund B1 "Re-emission"),
--   each body 0359's BYTE FOR BYTE except ` where true` on that one statement (every row, as before):
--     F13 catering_refund_sweep_begin(integer)   (0359 line 1884; service_role: the sweep's RPC)
--     F17 catering_refund_observe_set(boolean)   (0359 line 874; owner only, run in the SQL editor: it works today, and is
--                                                 fixed so no future caller can meet the same refusal)
--   Same signatures, SECURITY DEFINER, search_path pg_catalog, public, owner (CREATE OR REPLACE keeps it), and 0359's
--   privileges re-stated for both. NOTHING ELSE CHANGES: no table, no row, no other function, no grant beyond these two.
--   tests/sql-bare-writes-guard.test.ts now fails CI on any UPDATE / DELETE without a WHERE in a migration's function body.
-- PRE-FLIGHT (refuses by name, changes nothing): 0359 is not installed; either function missing or overloaded; a live
--   body that is already this file's ("already applied") or is not 0359's by BOTH fingerprints (0358's convention: a
--   later definer exists, re-emit from it); a mode, search_path, language, return type or privilege class that is not
--   0359's; a declared attribute that is not 0359's (STRICT, volatility, PARALLEL, LEAKPROOF, SECURITY DEFINER, the SET
--   configuration: 0359 declared none of the first four, so NOT STRICT, VOLATILE, PARALLEL UNSAFE, NOT LEAKPROOF), so a
--   later ALTER FUNCTION is never silently undone by CREATE OR REPLACE.
-- LOCKS: none on any table (CREATE OR REPLACE FUNCTION rewrites the two pg_proc rows). A sweep already running keeps the
--   old body for its own call; the next run uses this one.
-- DEPENDS ON: 0359 (applied to sim and prod). Independent of 0362 (B2): 0362 neither re-emits nor fingerprints these two
--   bodies, so either may be applied first.
-- PROOF: tests/catering-refund-0363-migration.test.ts (the body diff against 0359's text, and the REAL 0357 -> 0358 ->
--   0359 -> this file on PGlite), tests/sql-bare-writes-guard.test.ts, and the sim: F13 through the sim's PostgREST as
--   service_role answered 21000 before this file and a claim after it.
-- ROLLBACK: a new reviewed migration re-emitting 0359's two bodies (which re-breaks the sweep under PostgREST). No data
--   to undo.
begin;

-- ── Pre-flight ──────────────────────────────────────────────────────────────────────────────────────────
do $$
declare
  fp record;
  v_house text;
  v_exact text;
  v_attrs text;
  fp_ok boolean;
begin
  if to_regclass('public.catering_refund_observation') is null or to_regclass('public.catering_refund_payment_state') is null then
    raise exception '0363: 0359 is not applied (catering_refund_observation / catering_refund_payment_state missing)';
  end if;
  -- (sig, 0359's house, 0359's exact, this file's house, this file's exact, 0359's privilege class)
  for fp in select * from (values
      ('catering_refund_observe_set(boolean)', '84627581d963cb52e7663939dc1d5764', 'e328337ffd603483f803d8c158aa0266', 'cc72c80beb051c456e4f434d8846abaf', '2728bc43d2d30924666a4f00d3ad10a8', 'private'),
      ('catering_refund_sweep_begin(integer)', '978568fb1c2e911dc224c72bf81ff85f', '02589245003b14c392e8524b21699231', 'bf4be97a3a70e99d0419675d4c6c7626', 'c6293c8d8effb504b4b82ffd0fccfa8c', 'worker')
    ) as x(sig, house, exact, house_new, exact_new, cls) loop
    if to_regprocedure('public.' || fp.sig) is null then
      raise exception '0363: function public.% is missing (0359 must be applied first)', fp.sig;
    end if;
    select md5(regexp_replace(p.prosrc, '[^\x21-\x7E]+', '', 'g')),
           md5(btrim(regexp_replace(p.prosrc, '\s*[\r\n]+\s*', E'\n', 'g'), E' \t\r\n'))
      into v_house, v_exact from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure;
    if v_house = fp.house_new and v_exact = fp.exact_new then
      raise exception '0363: already applied (the live body of public.% is this file''s)', fp.sig;
    end if;
    if v_house is distinct from fp.house or v_exact is distinct from fp.exact then
      raise exception '0363: the live body of public.% (md5 %, exact %) is not 0359''s -- a later definer exists; re-emit from it. Refusing.',
        fp.sig, v_house, v_exact;
    end if;
    if not (select p.prosecdef and p.prolang = (select l.oid from pg_language l where l.lanname = 'plpgsql')
                   and p.prorettype = 'jsonb'::regtype and not p.proretset
                   and p.proconfig is not null and array_length(p.proconfig, 1) = 1
                   and replace(p.proconfig[1], ' ', '') = 'search_path=pg_catalog,public'
              from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure) then
      raise exception '0363: public.% is not 0359''s SECURITY DEFINER plpgsql jsonb function with search_path pg_catalog, public', fp.sig;
    end if;
    -- 0359's declared attributes (CREATE OR REPLACE below resets every one of them to what this file declares).
    select format('STRICT %s, volatility %s, parallel %s, LEAKPROOF %s, SECURITY DEFINER %s, config %s', p.proisstrict::text, p.provolatile,
                  p.proparallel, p.proleakproof::text, p.prosecdef::text, coalesce(p.proconfig::text, 'none')),
           (not p.proisstrict and p.provolatile = 'v' and p.proparallel = 'u' and not p.proleakproof and p.prosecdef
                     and p.proconfig is not null and array_length(p.proconfig, 1) = 1
                     and replace(p.proconfig[1], ' ', '') = 'search_path=pg_catalog,public')
      into v_attrs, fp_ok from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure;
    if not fp_ok then
      raise exception '0363: public.% is not declared as 0359 declared it (%; 0359: STRICT false, volatility v, parallel u, LEAKPROOF false, SECURITY DEFINER true, config search_path=pg_catalog, public). A later ALTER FUNCTION changed it; re-emit from that state. Refusing.',
        fp.sig, v_attrs;
    end if;
    if fp.cls = 'private' and exists (select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                        where p.oid = ('public.' || fp.sig)::regprocedure and a.grantee <> p.proowner) then
      raise exception '0363: public.% is no longer private (someone other than the owner may execute it). Refusing.', fp.sig;
    end if;
    if fp.cls = 'worker' and (exists (select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                       where p.oid = ('public.' || fp.sig)::regprocedure and a.grantee <> p.proowner
                                         and (a.grantee <> 'service_role'::regrole::oid or a.is_grantable))
                              or not has_function_privilege('service_role', ('public.' || fp.sig)::regprocedure, 'EXECUTE')) then
      raise exception '0363: the privileges of public.% are not 0359''s (service_role EXECUTE only). Refusing.', fp.sig;
    end if;
  end loop;
  if (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'catering_refund_observe_set') <> 1
     or (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'catering_refund_sweep_begin') <> 1 then
    raise exception '0363: catering_refund_observe_set / catering_refund_sweep_begin has more than one overload. Refusing.';
  end if;
  -- What the assertions compare after the re-emission: the two owners and the size of the refund family.
  perform set_config('catering_refund_0363.owners',
    (select string_agg(p.proowner::text, ',' order by p.oid) from pg_proc p
      where p.oid in ('public.catering_refund_observe_set(boolean)'::regprocedure, 'public.catering_refund_sweep_begin(integer)'::regprocedure)), true);
  perform set_config('catering_refund_0363.family',
    (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'catering\_refund\_%'), true);
end $$;

-- ── F17 re-emitted FROM 0359 (0359 line 856): 0359's body + ` where true` on the turn-on stamp ──────────────
create or replace function public.catering_refund_observe_set(p_on boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  o public.catering_refund_observation%rowtype;
  v_now timestamptz;
  v_n bigint := 0;
  v_rows bigint;
begin
  if p_on is null then raise exception 'invalid_request' using errcode = 'P0001'; end if;
  select * into o from public.catering_refund_observation x where x.id for update;
  if not found then raise exception 'observation_row_missing' using errcode = 'P0001'; end if;
  v_now := clock_timestamp();
  update public.catering_refund_observation x
     set transitions = x.transitions + 1, observe_on = p_on, transitioned_at = v_now
   where x.id;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'observation_row_missing' using errcode = 'P0001'; end if;
  if p_on then
    update public.catering_refund_payment_state x set dirty_since = greatest(x.dirty_since, v_now) where true;
    get diagnostics v_n = row_count;
  end if;
  return jsonb_build_object('transitions', o.transitions + 1, 'observe_on', p_on, 'transitioned_at', v_now, 'stamped', v_n);
end $$;

-- ── F13 re-emitted FROM 0359 (0359 line 1860): 0359's body + ` where true` on the resume stamp ────────────────
create or replace function public.catering_refund_sweep_begin(p_limit integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  o public.catering_refund_observation%rowtype;
  v_now timestamptz;
  v_resumed boolean;
  v_rows bigint := 0;
  v_claim uuid := gen_random_uuid();
  v_n bigint;
  v_due jsonb;
begin
  select * into o from public.catering_refund_observation x where x.id for update;
  if not found then raise exception 'observation_row_missing' using errcode = 'P0001'; end if;
  v_now := clock_timestamp();
  if not o.observe_on then
    return jsonb_build_object('claimed', false, 'reason', 'observe_not_recorded');
  end if;
  if o.lease_until is not null and o.lease_until > v_now then
    return jsonb_build_object('claimed', false, 'reason', 'busy');
  end if;
  v_resumed := o.last_claim_at is null
            or o.last_claim_at <= v_now - public.catering_refund_liveness_interval()
            or o.last_claim_transitions is distinct from o.transitions;
  if v_resumed then
    update public.catering_refund_payment_state x set dirty_since = greatest(x.dirty_since, v_now) where true;
    get diagnostics v_rows = row_count;
  end if;
  update public.catering_refund_observation x
     set lease_until = v_now + interval '330 seconds', last_claim_at = v_now, last_claim_transitions = x.transitions,
         last_claim_id = v_claim, resumed_at = case when v_resumed then v_now else x.resumed_at end
   where x.id;
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'observation_row_missing' using errcode = 'P0001'; end if;
  -- The work list WITHOUT its per-payment `states` map (that map is the harness's twin check of F14 against F3; the
  -- worker needs the two id lists and the counts only, so the answer's size does not grow with the payment count).
  v_due := public.catering_refund_sweep_due(p_limit) - 'states';
  return jsonb_build_object('claimed', true, 'claim_id', v_claim, 'claimed_at', v_now, 'resumed', v_resumed,
                            'resumed_rows', v_rows, 'transitions', o.transitions, 'due', v_due);
end $$;

-- ── Privileges: 0359's, re-stated for the two (CREATE OR REPLACE keeps the ACL; this says it again) ──────────
revoke all on function public.catering_refund_observe_set(boolean) from public, anon, authenticated, service_role;
revoke all on function public.catering_refund_sweep_begin(integer) from public, anon, authenticated, service_role;
grant execute on function public.catering_refund_sweep_begin(integer) to service_role;

-- ── Assertions (raise = nothing in this file is kept) ───────────────────────────────────────────────────
do $$
declare
  fp record;
  fp_ok boolean;
  r text;
  v_house text;
  v_exact text;
  v_back text;
  v_attrs text;
  v_n int;
begin
  for fp in select * from (values
      ('catering_refund_observe_set(boolean)', 'e328337ffd603483f803d8c158aa0266', 'cc72c80beb051c456e4f434d8846abaf', '2728bc43d2d30924666a4f00d3ad10a8', 'private'),
      ('catering_refund_sweep_begin(integer)', '02589245003b14c392e8524b21699231', 'bf4be97a3a70e99d0419675d4c6c7626', 'c6293c8d8effb504b4b82ffd0fccfa8c', 'worker')
    ) as x(sig, exact_old, house_new, exact_new, cls) loop
    select md5(regexp_replace(p.prosrc, '[^\x21-\x7E]+', '', 'g')),
           md5(btrim(regexp_replace(p.prosrc, '\s*[\r\n]+\s*', E'\n', 'g'), E' \t\r\n')),
           md5(btrim(regexp_replace(replace(p.prosrc, 'v_now) where true;', 'v_now);'), '\s*[\r\n]+\s*', E'\n', 'g'), E' \t\r\n')),
           (length(p.prosrc) - length(replace(p.prosrc, ' where true;', ''))) / length(' where true;')
      into v_house, v_exact, v_back, v_n from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure;
    if v_house is distinct from fp.house_new or v_exact is distinct from fp.exact_new then
      raise exception '0363: the body written for public.% is not this file''s (md5 %, exact %)', fp.sig, v_house, v_exact;
    end if;
    -- The ONLY change: one ` where true`; taking it out gives 0359's body back.
    if v_n <> 1 or v_back is distinct from fp.exact_old then
      raise exception '0363: public.% differs from 0359''s body by more than the one where true', fp.sig;
    end if;
    if not (select p.prosecdef and p.prolang = (select l.oid from pg_language l where l.lanname = 'plpgsql')
                   and p.prorettype = 'jsonb'::regtype and not p.proretset
                   and p.proconfig is not null and array_length(p.proconfig, 1) = 1
                   and replace(p.proconfig[1], ' ', '') = 'search_path=pg_catalog,public'
              from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure) then
      raise exception '0363: public.% lost its mode, language, return type or search_path', fp.sig;
    end if;
    select format('STRICT %s, volatility %s, parallel %s, LEAKPROOF %s, SECURITY DEFINER %s, config %s', p.proisstrict::text, p.provolatile,
                  p.proparallel, p.proleakproof::text, p.prosecdef::text, coalesce(p.proconfig::text, 'none')),
           (not p.proisstrict and p.provolatile = 'v' and p.proparallel = 'u' and not p.proleakproof and p.prosecdef
                     and p.proconfig is not null and array_length(p.proconfig, 1) = 1
                     and replace(p.proconfig[1], ' ', '') = 'search_path=pg_catalog,public')
      into v_attrs, fp_ok from pg_proc p where p.oid = ('public.' || fp.sig)::regprocedure;
    if not fp_ok then
      raise exception '0363: public.% is not declared as 0359 declared it after the re-emission (%)', fp.sig, v_attrs;
    end if;
    if fp.cls = 'private' and exists (select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                        where p.oid = ('public.' || fp.sig)::regprocedure and a.grantee <> p.proowner) then
      raise exception '0363: public.% is private and someone other than the owner may execute it', fp.sig;
    end if;
    if fp.cls = 'worker' then
      if exists (select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  where p.oid = ('public.' || fp.sig)::regprocedure and a.grantee <> p.proowner
                    and (a.grantee <> 'service_role'::regrole::oid or a.is_grantable)) then
        raise exception '0363: public.% has an unexpected grantee or a grant option in its ACL', fp.sig;
      end if;
      if not has_function_privilege('service_role', ('public.' || fp.sig)::regprocedure, 'EXECUTE') then
        raise exception '0363: service_role cannot execute public.%', fp.sig;
      end if;
    end if;
    foreach r in array array['public', 'anon', 'authenticated'] loop
      if has_function_privilege(r, ('public.' || fp.sig)::regprocedure, 'EXECUTE') then
        raise exception '0363: % may execute public.% (RPC escape)', r, fp.sig;
      end if;
    end loop;
  end loop;
  if (select string_agg(p.proowner::text, ',' order by p.oid) from pg_proc p
       where p.oid in ('public.catering_refund_observe_set(boolean)'::regprocedure, 'public.catering_refund_sweep_begin(integer)'::regprocedure))
     is distinct from current_setting('catering_refund_0363.owners', true) then
    raise exception '0363: the owner of a re-emitted function changed';
  end if;
  if (select count(*)::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'catering\_refund\_%')
     is distinct from current_setting('catering_refund_0363.family', true) then
    raise exception '0363: the refund family gained or lost a function';
  end if;
end $$;

commit;
