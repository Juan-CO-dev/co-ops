-- 0365_vendor_import_account_binding
-- Authored 2026-11-30.
-- APPLIED TO PROD 2026-12-02 (ledger 20261202193158; sim 20261202193108). Juan approved the always-active guard (no OFF switch) 2026-12-01.
-- Plan: _plan/PLAN-vendor-binding.md under CC's rulings in _plan/RULINGS-followups-triage.md.
-- Re-emit only 0293's shop apply. A winning invoice claim checks its frozen
-- account map after serializing with the settings writer, before locking vendors.
begin;

do $preflight$
declare
  v_proc regprocedure := to_regprocedure('public.apply_vendor_import_shop(uuid,text,uuid,jsonb)');
begin
  if (select count(*) from pg_proc where pronamespace = 'public'::regnamespace
      and proname = 'apply_vendor_import_shop') <> 1 or v_proc is null then
    raise exception '0365: expected exactly the 0293 shop apply signature';
  end if;
  if not exists (
    select 1 from pg_proc p where p.oid = v_proc and p.prokind = 'f'
      and p.prorettype = 'jsonb'::regtype and p.prosecdef and p.provolatile = 'v'
      and p.proconfig = array['search_path=pg_catalog, public']
      and md5(regexp_replace(p.prosrc,'[^\x21-\x7E]+','','g')) = '7736a5c688966794232ad5f860546234'
      and has_function_privilege('service_role', p.oid, 'EXECUTE')
      and not has_function_privilege('anon', p.oid, 'EXECUTE')
      and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
      and not exists (
        select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        where acl.grantee not in (p.proowner, 'service_role'::regrole::oid)
      )
  ) then
    raise exception '0365: 0293 shop apply body, attributes or EXECUTE grants drifted';
  end if;
  if not exists (
    select 1 from pg_proc p join pg_roles owner_role on owner_role.oid = p.proowner
      cross join pg_class accounts
    where p.oid = v_proc and accounts.oid = 'public.vendor_location_accounts'::regclass
      and not accounts.relforcerowsecurity
      and (p.proowner = accounts.relowner or (
        owner_role.rolbypassrls
        and has_table_privilege(p.proowner, 'public.vendor_location_accounts', 'SELECT')
        and has_table_privilege(p.proowner, 'public.vendor_location_accounts', 'UPDATE')
      ))
  ) then
    raise exception '0365: shop apply definer must see every account mapping';
  end if;
  if not exists (
    select 1 from pg_index i join pg_class ix on ix.oid = i.indexrelid
    where i.indrelid = 'public.vendor_location_accounts'::regclass
      and ix.relname = 'vendor_location_accounts_active_number_ix'
      and i.indisvalid and i.indisunique and i.indnkeyatts = 2
      and pg_get_indexdef(i.indexrelid, 1, false) = 'vendor_id'
      and pg_get_indexdef(i.indexrelid, 2, false) = 'account_number'
      and pg_get_expr(i.indpred, i.indrelid) = 'active'
  ) then
    raise exception '0365: expected valid unique vendor_location_accounts_active_number_ix';
  end if;
end $preflight$;

create or replace function public.apply_vendor_import_shop(p_batch_id uuid, p_plan_digest text, p_actor uuid, p_ops jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_batch public.vendor_import_batches%rowtype;
  v_sku public.vendor_items%rowtype;
  v_observation public.vendor_import_observations%rowtype;
  v_claim uuid; v_sku_id uuid; v_lane uuid; v_pack_location uuid; v_actor_role text;
  v_op jsonb; v_before jsonb; v_price jsonb; v_chain jsonb; v_measures jsonb;
  v_result jsonb; v_saved jsonb; v_outcomes jsonb := '[]'; v_key text; v_written int;
  -- 0365 binding begin
  v_binding jsonb;
  v_current_binding jsonb;
  v_lock_timeout integer;
  -- 0365 binding end
begin
  if p_plan_digest is null or p_plan_digest !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_ops) is distinct from 'array' or jsonb_array_length(p_ops) = 0 then
    raise exception 'invalid_payload';
  end if;
  select * into v_batch from public.vendor_import_batches where id = p_batch_id;
  if not found then raise exception 'batch_not_found'; end if;
  if v_batch.location_id is null then raise exception 'global_batch_requires_global_apply'; end if;
  select role into v_actor_role from public.users where id = p_actor and active;
  if not found or v_actor_role not in ('gm','moo','owner','cgs') then raise exception 'forbidden'; end if;
  if v_actor_role = 'gm' and not exists (
    select 1 from public.user_locations where user_id = p_actor and location_id = v_batch.location_id and active
  ) then raise exception 'forbidden'; end if;
  if not exists (select 1 from public.locations where id = v_batch.location_id and active) then raise exception 'forbidden'; end if;
  -- Same claim-first retry discipline as 0211/0259. The claim rolls back on every refusal.
  insert into public.vendor_import_applies(batch_id, plan_digest, applied_by, result)
    values(p_batch_id, p_plan_digest, p_actor, '{}')
    on conflict (batch_id, plan_digest) do nothing returning id into v_claim;
  if v_claim is null then
    select result into v_result from public.vendor_import_applies
      where batch_id = p_batch_id and plan_digest = p_plan_digest;
    return v_result;
  end if;
  select * into v_batch from public.vendor_import_batches where id = p_batch_id for update;
  if v_batch.status <> 'staged' then raise exception 'batch_already_applied'; end if;
  -- 0365 binding begin
  if v_batch.adapter = 'usfoods-invoice-csv' or v_batch.report ? 'account_binding' then
    -- The statement after LOCK must see the mapping that committed during the wait.
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'isolation_not_read_committed';
    end if;
    -- pg_settings reports lock_timeout in milliseconds.
    select setting::integer into v_lock_timeout from pg_settings where name = 'lock_timeout';
    if v_lock_timeout = 0 or v_lock_timeout >= 5000 then
      perform set_config('lock_timeout', '5000', true);
    end if;
    lock table public.vendor_location_accounts in share mode;
    perform set_config('lock_timeout', v_lock_timeout::text, true);

    v_binding := v_batch.report -> 'account_binding';
    if jsonb_typeof(v_binding) is distinct from 'object' or v_binding = '{}'::jsonb then
      raise exception 'stale_before_state:account_binding';
    end if;
    if v_batch.account_id is null or not (v_binding ? v_batch.account_id)
       or (v_binding ->> v_batch.account_id is not null
           and v_binding ->> v_batch.account_id <> v_batch.location_id::text)
       or exists (select 1 from jsonb_each(v_binding) e where jsonb_typeof(e.value) not in ('string','null')) then
      raise exception 'stale_before_state:account_binding';
    end if;
    -- Drive the join from every staged key, including lines excluded from this shop.
    select jsonb_object_agg(k.account_number, a.location_id) into v_current_binding
      from jsonb_object_keys(v_binding) as k(account_number)
      left join public.vendor_location_accounts a on a.vendor_id = v_batch.vendor_id
        and a.account_number = k.account_number and a.active;
    if v_current_binding is distinct from v_binding then
      raise exception 'stale_before_state:account_binding';
    end if;
  end if;
  -- 0365 binding end
  perform 1 from public.vendors where id = v_batch.vendor_id and active for update;
  if not found then raise exception 'vendor_not_found'; end if;
  if exists (select 1 from jsonb_array_elements(p_ops) o where o->>'action' is distinct from 'sku.price_supersede') then
    raise exception 'unsupported_op';
  end if;
  if exists (select 1 from jsonb_array_elements(p_ops) o group by o->>'sku_id' having count(*) > 1) then
    raise exception 'conflicting_operations';
  end if;
  -- Lock every SKU in a stable order BEFORE reading or locking its pack / price lanes.
  for v_sku_id in select distinct (o->>'sku_id')::uuid from jsonb_array_elements(p_ops) o order by 1 loop
    perform 1 from public.vendor_items where id = v_sku_id and vendor_id = v_batch.vendor_id and active
      and (location_id is null or location_id = v_batch.location_id) for update;
    if not found then raise exception 'foreign_sku'; end if;
  end loop;
  -- Validate ALL staged snapshots before writing any price.
  for v_op in select o from jsonb_array_elements(p_ops) o order by o->>'sku_id' loop
    v_sku_id := (v_op->>'sku_id')::uuid;
    v_key := (v_op->>'source_row') || ':price'; v_before := v_op->'before';
    if v_before is distinct from v_batch.report#>array['before_state',v_key] then raise exception 'plan_changed'; end if;
    select * into v_observation from public.vendor_import_observations
      where batch_id = p_batch_id and source_row = (v_op->>'source_row')::int and kind = 'price' and sku_id = v_sku_id;
    if not found or v_op->'after' is distinct from v_observation.proposed then raise exception 'plan_changed'; end if;
    if exists (
      select 1 from public.vendor_import_observations prior join public.vendor_import_batches b on b.id = prior.batch_id
      where b.vendor_id = v_batch.vendor_id and b.location_id = v_batch.location_id and b.status = 'applied'
        and prior.decision = 'accept' and prior.sku_id = v_sku_id and prior.kind = 'price'
        and (case when prior.payload ? 'receipt_doc' then prior.payload->>'last_purchase_date' else prior.payload->>'exported_at' end)::date >
          (case when v_observation.payload ? 'receipt_doc' then v_observation.payload->>'last_purchase_date' else v_observation.payload->>'exported_at' end)::date
    ) then raise exception 'stale_before_state:%',v_sku_id; end if;
    select * into v_sku from public.vendor_items where id = v_sku_id;
    if v_sku.item_number is not null and exists(select 1 from public.vendor_items
      where vendor_id = v_batch.vendor_id and item_number = v_sku.item_number and id <> v_sku_id
        and (location_id is null or location_id = v_batch.location_id)) then
      raise exception 'stale_before_state:%',v_sku_id;
    end if;
    if v_observation.match_rule = 'name_exact' and exists(select 1 from public.vendor_items
      where vendor_id = v_batch.vendor_id and id <> v_sku_id and (location_id is null or location_id = v_batch.location_id)
        and btrim(regexp_replace(lower(name),'[^[:alnum:]]+',' ','g')) =
          btrim(regexp_replace(lower(v_observation.payload->>'description'),'[^[:alnum:]]+',' ','g'))) then
      raise exception 'stale_before_state:%',v_sku_id;
    end if;
    v_pack_location := null;
    if exists(select 1 from public.sku_pack_levels where sku_id = v_sku_id and active and location_id = v_batch.location_id) then
      v_pack_location := v_batch.location_id;
    end if;
    select coalesce(jsonb_agg(to_jsonb(l) order by l.id), '[]') into v_chain from
      (select id,label,contains_qty,contains_level_id,contains_measure_unit,display_ordinal
       from public.sku_pack_levels where sku_id = v_sku_id and active and location_id is not distinct from v_pack_location) l;
    select coalesce(jsonb_agg(to_jsonb(m) order by m.label), '[]') into v_measures from
      (select label,dimension,to_base_factor from public.measure_units where active and label in
        (select x->>'contains_measure_unit' from jsonb_array_elements(v_chain) x)) m;
    if v_pack_location is distinct from (v_before->>'pack_location_id')::uuid
      or v_chain is distinct from v_before->'pack_levels' or v_measures is distinct from v_before->'measures'
      or v_sku.name is distinct from v_before->>'name'
      or to_jsonb(v_sku.price_basis) is distinct from nullif(v_before->'price_basis','null'::jsonb)
      or to_jsonb(v_sku.item_number) is distinct from nullif(v_before->'item_number','null'::jsonb) then
      raise exception 'stale_before_state:%',v_sku_id;
    end if;
    select id into v_lane from public.sku_price_lanes where sku_id = v_sku_id and location_id = v_batch.location_id and active for update;
    select jsonb_build_object('id',id,'unit_price',unit_price,'effective_date',effective_date) into v_price
      from public.vendor_price_history where vendor_item_id = v_sku_id
        and ((v_lane is null and location_id is null) or (v_lane is not null and price_lane_id = v_lane))
      order by effective_date desc, recorded_at desc, id desc limit 1;
    if v_lane is distinct from (v_before->>'price_lane_id')::uuid
      or (case when v_lane is null then 'global' else 'shop' end) is distinct from v_before->>'based_on'
      or (v_price->>'id') is distinct from (v_before->>'id')
      or (v_price->>'unit_price')::numeric is distinct from (v_before->>'unit_price')::numeric
      or (v_price->>'effective_date') is distinct from (v_before->>'effective_date') then
      raise exception 'stale_before_state:%',v_sku_id;
    end if;
    if (v_op#>>'{after,unit_price}')::numeric <= 0 or v_op#>>'{after,unit_price}' is null
      or v_op#>>'{after,unit_price}' in ('NaN','Infinity','-Infinity') or v_op#>>'{after,effective_date}' is null
      or (v_op#>>'{after,effective_date}')::date < (v_price->>'effective_date')::date then raise exception 'invalid_price'; end if;
  end loop;
  for v_op in select o from jsonb_array_elements(p_ops) o order by o->>'sku_id' loop
    -- Reuse the exact lane writer; its signature and lane-opening logic remain untouched.
    v_saved := public.save_sku_shop_price((v_op->>'sku_id')::uuid, v_batch.location_id,
      (v_op#>>'{after,unit_price}')::numeric, (v_op#>>'{after,effective_date}')::date,
      p_actor, 'vendor_import', p_batch_id::text || ':row:' || (v_op->>'source_row'));
    v_outcomes := v_outcomes || jsonb_build_array(jsonb_build_object('action',v_op->>'action',
      'sku_id',v_op->>'sku_id','source_row',v_op->'source_row','new_ids',jsonb_build_array(v_saved->>'price_id'),
      'before',v_op->'before','after',v_op->'after','price_lane_id',v_saved->'lane_id','lane_created',v_saved->'lane_created'));
  end loop;
  update public.vendor_import_observations set decision = 'skip' where batch_id = p_batch_id;
  for v_op in select o from jsonb_array_elements(p_ops) o loop
    update public.vendor_import_observations set decision = 'accept' where batch_id = p_batch_id
      and source_row = (v_op->>'source_row')::int and kind = 'price';
    get diagnostics v_written = row_count;
    if v_written <> 1 then raise exception 'plan_changed'; end if;
  end loop;
  update public.vendor_import_batches set status = 'applied' where id = p_batch_id and status = 'staged';
  get diagnostics v_written = row_count;
  if v_written <> 1 then raise exception 'batch_already_applied'; end if;
  v_result := jsonb_build_object('batch_id',p_batch_id,'plan_digest',p_plan_digest,'ops',v_outcomes,'non_atomic','[]'::jsonb);
  update public.vendor_import_applies set result = v_result where id = v_claim;
  get diagnostics v_written = row_count;
  if v_written <> 1 then raise exception 'apply_not_found'; end if;
  return v_result || jsonb_build_object('_audit',true);
end $$;

revoke all on function public.apply_vendor_import_shop(uuid,text,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.apply_vendor_import_shop(uuid,text,uuid,jsonb) to service_role;

commit;
