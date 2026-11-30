/**
 * CC runs on sim only, with the optional pg driver installed locally.
 * Set SIM_DATABASE_URL and SIM_SUPABASE_SERVICE_ROLE_KEY (sim service_role JWT).
 * Run with --baseline-0293 before installing 0365 and with no flag afterward.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { SIM_PROJECT, simDatabaseTarget } from '../sim-0270-0271-lock-check-lib.mjs';

const ACCOUNTS = 'public.vendor_location_accounts';
const DAY = '2001-03-05';
const fingerprints = {
  '0293': '7736a5c688966794232ad5f860546234',
  '0365': '946d78fcf571264be6d2efa876a1d0b4',
};

class ProofFailure extends Error {}
const check = (ok, label) => { if (!ok) throw new ProofFailure(label); };
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const print = value => console.log(JSON.stringify(value));
const sqlState = code => typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown';

function serviceKey() {
  const key = process.env.SIM_SUPABASE_SERVICE_ROLE_KEY;
  let claims;
  try { claims = JSON.parse(Buffer.from(key?.split('.')[1] ?? '', 'base64url').toString('utf8')); }
  catch { throw new ProofFailure('set SIM_SUPABASE_SERVICE_ROLE_KEY to the sim service_role JWT'); }
  check(claims?.ref === SIM_PROJECT && claims.role === 'service_role', 'expected the sim service_role JWT');
  return key;
}

async function rest(key, path, body, method = 'POST') {
  const start = performance.now();
  try {
    const response = await fetch('https://' + SIM_PROJECT + '.supabase.co/rest/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(25_000),
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json',
        Prefer: 'return=representation,count=exact' },
      body: JSON.stringify(body),
    });
    return { status: response.status, ok: response.ok, data: await response.json(), elapsedMs: Math.round(performance.now() - start) };
  } catch {
    return { status: 0, ok: false, data: {}, elapsedMs: Math.round(performance.now() - start) };
  }
}

function success(reply, label) {
  check(reply.ok, label + ' failed (HTTP ' + reply.status + ', SQLSTATE ' + sqlState(reply.data?.code) + ')');
  return reply.data;
}

async function preflight(db, phase) {
  const ready = await one(db, String.raw`
    select current_database() = 'postgres' as db_ok,
           md5(regexp_replace(p.prosrc,'[^\x21-\x7E]+','','g')) as fingerprint,
           p.prosecdef and p.provolatile = 'v' and not c.relforcerowsecurity
             and (p.proowner = c.relowner or r.rolbypassrls) as definer_ok
      from pg_proc p join pg_roles r on r.oid = p.proowner
      cross join pg_class c
     where p.oid = to_regprocedure('public.apply_vendor_import_shop(uuid,text,uuid,jsonb)')
       and c.oid = 'public.vendor_location_accounts'::regclass`);
  check(ready?.db_ok && ready.definer_ok && ready.fingerprint === fingerprints[phase], 'unexpected installed function fingerprint or definer');
  const overrides = (await db.query(`
    select coalesce(r.rolname, '(all roles)') as role,
           case when s.setdatabase = 0 then '(all databases)' else current_database() end as database,
           setting
      from pg_db_role_setting s left join pg_roles r on r.oid = s.setrole
      cross join lateral unnest(s.setconfig) as setting
     where (s.setrole = 0 or r.rolname in ('authenticator','service_role'))
       and s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
       and split_part(setting,'=',1) in ('statement_timeout','lock_timeout','default_transaction_isolation')
     order by role, database, setting`)).rows;
  const defaults = await one(db, "select jsonb_object_agg(name, reset_val || coalesce(unit,'')) as settings from pg_settings where name in ('statement_timeout','lock_timeout','default_transaction_isolation')");
  print({ apiRoleOverrides: overrides, controlSessionDefaults: defaults.settings });
}

async function transaction(db, work) {
  await db.query('begin');
  try {
    await work();
    await db.query('commit');
  } catch (error) {
    await db.query('rollback');
    throw error;
  }
}

async function seed(ctx, label, ops, mapped) {
  const shop = randomUUID();
  const tag = 'SIM-0365-' + shop;
  const f = { label, shop, tag, actor: randomUUID(), vendor: randomUUID(), otherVendor: randomUUID(), accountId: randomUUID(),
    account: '000' + BigInt('0x' + shop.replaceAll('-', '').slice(0, 12)), skus: [] };
  const { db } = ctx;
  ctx.fixtures.push(f);
  print({ fixture: label, shop, actor: f.actor, vendor: f.vendor, otherVendor: f.otherVendor });
  await transaction(db, async () => {
    await db.query("insert into public.users(id,name,role,pin_hash,active) values($1,$2,'owner',$2,true)", [f.actor, tag]);
    await db.query("insert into public.locations(id,name,code,type,active,created_by) values($1,$2,$2,'permanent',true,$3)", [shop, tag, f.actor]);
    await db.query("insert into public.vendors(id,name,active,created_by,updated_by) values($1,$3,true,$4,$4),($2,$3 || ' (other)',true,$4,$4)",
      [f.vendor, f.otherVendor, tag, f.actor]);
    for (let i = 0; i < ops; i++) {
      const id = randomUUID();
      const name = tag + ' SKU ' + (i + 1);
      await db.query("insert into public.vendor_items(id,vendor_id,name,price_basis,active,created_by,notes) values($1,$2,$3,'per_case',true,$4,$5)",
        [id, f.vendor, name, f.actor, tag]);
      const price = await one(db, "insert into public.vendor_price_history(vendor_item_id,unit_price,effective_date,recorded_by) values($1,10,'2001-03-01',$2) returning id", [id, f.actor]);
      f.skus.push({ id, before: { id: price.id, unit_price: 10, effective_date: '2001-03-01', name,
        price_basis: 'per_case', item_number: null, pack_levels: [], measures: [], based_on: 'global', price_lane_id: null, pack_location_id: null } });
    }
    if (mapped) {
      await db.query("insert into public.vendor_location_accounts(id,vendor_id,location_id,account_number,created_by,updated_by) values($1,$2,$3,$4,$5,$5)",
        [f.accountId, f.vendor, shop, f.account, f.actor]);
    }
  });
  return f;
}

async function stage(key, f, skus, { global = false, mapped = false } = {}) {
  const digest = createHash('sha256').update(randomUUID()).digest('hex');
  const ops = skus.map(({ id, before }, i) => ({
    action: 'sku.price_supersede', sku_id: id, source_row: i + 1, before, after: { unit_price: 12, effective_date: DAY },
  }));
  const report = { before_state: Object.fromEntries(ops.map(op => [op.source_row + ':price', op.before])) };
  if (!global) report.account_binding = { [f.account]: mapped ? f.shop : null };
  const p_batch = { vendor_id: f.vendor, location_id: global ? null : f.shop, account_id: global ? null : f.account,
    adapter: global ? 'sim-fixture' : 'usfoods-invoice-csv', adapter_version: '1', source_name: f.tag + '.csv',
    source_sha256: digest, exported_at: DAY, created_by: f.actor, row_count: ops.length, report };
  const p_observations = ops.map(op => ({
    source_row: op.source_row, kind: 'price', reason: 'price_changed', proposed: op.after,
    match: { rule: 'name_exact', sku_id: op.sku_id, candidates: [] }, row: { description: op.before.name, exported_at: DAY },
  }));
  const staged = success(await rest(key, 'rpc/stage_vendor_import', { p_batch, p_observations }), 'stage fixture');
  check(staged?.created && staged.batch_id, 'fixture batch creation');
  return { id: staged.batch_id, digest, ops, global };
}

function apply(key, f, batch) {
  const rpc = batch.global ? 'apply_vendor_import' : 'apply_vendor_import_shop';
  return rest(key, 'rpc/' + rpc, { p_batch_id: batch.id, p_actor: f.actor, p_plan_digest: batch.digest, p_ops: batch.ops });
}

function edit(key, f, { remove = false, unrelated = false } = {}) {
  const fields = { account_number: f.account, active: !remove, updated_by: f.actor, updated_at: new Date().toISOString() };
  if (remove) {
    const filters = new URLSearchParams({ id: 'eq.' + f.accountId, active: 'eq.true', account_number: 'eq.' + f.account });
    return rest(key, 'vendor_location_accounts?' + filters, fields, 'PATCH');
  }
  return rest(key, 'vendor_location_accounts', {
    ...fields, vendor_id: unrelated ? f.otherVendor : f.vendor, location_id: f.shop, created_by: f.actor,
  });
}

async function assertEdit(db, reply, f, { remove = false, unrelated = false } = {}) {
  const data = success(reply, 'settings write');
  const row = await one(db, "select active from public.vendor_location_accounts where vendor_id=$1 and location_id=$2 and account_number=$3",
    [unrelated ? f.otherVendor : f.vendor, f.shop, f.account]);
  check(data?.length === 1 && row?.active === !remove, 'settings changed exactly one fixture mapping');
}

async function assertState(db, f, batch, applied) {
  const s = await one(db, `
    select b.status,
           (select count(*)::int from public.vendor_import_applies a where a.batch_id = b.id) as claims,
           (select a.result from public.vendor_import_applies a where a.batch_id = b.id and a.plan_digest = $2) as result,
           (select array_agg(o.decision order by o.source_row) from public.vendor_import_observations o where o.batch_id = b.id) as decisions,
           (select count(*)::int from public.vendor_price_history p where p.vendor_item_id = any($3::uuid[])) as history,
           (select count(*)::int from public.vendor_price_history p where p.vendor_item_id = any($3::uuid[])
             and p.location_id is not distinct from b.location_id and p.unit_price = 12 and p.effective_date = $5) as prices,
           (select count(*)::int from public.sku_price_lanes l where l.sku_id = any($3::uuid[])) as lanes,
           (select count(*)::int from public.sku_price_lanes l where l.sku_id = any($3::uuid[]) and l.location_id = $4 and l.active) as shop_lanes
      from public.vendor_import_batches b where b.id = $1`,
  [batch.id, batch.digest, batch.ops.map(op => op.sku_id), f.shop, DAY]);
  const n = batch.ops.length;
  const lanes = applied && !batch.global ? n : 0;
  check(s?.status === (applied ? 'applied' : 'staged') && s.claims === Number(applied)
    && s.history === n * (applied ? 2 : 1) && s.prices === (applied ? n : 0)
    && s.lanes === lanes && s.shop_lanes === lanes && s.decisions?.length === n
    && s.decisions.every(d => d === (applied ? 'accept' : null)), f.label + ' durable state');
  return s.result;
}

async function waiter(db, blocker, mode, granted, relation = ACCOUNTS, excludePid = null) {
  const deadline = performance.now() + 3200;
  do {
    const { rows } = await db.query(`
      select a.pid, coalesce(floor(extract(epoch from clock_timestamp() - l.waitstart) * 1000),0)::int as wait_ms,
             (extract(epoch from l.waitstart) * 1000)::double precision as started_ms
        from pg_stat_activity a join pg_locks l on l.pid = a.pid
       where a.datname = current_database() and a.usename = 'authenticator'
         and a.wait_event_type = 'Lock' and $1::int = any(pg_blocking_pids(a.pid))
         and a.pid is distinct from $5::int
         and l.locktype = 'relation' and l.relation = $2::regclass and l.mode = $3 and l.granted = $4 and ($4 or l.waitstart is not null)`,
    [blocker, relation, mode, granted, excludePid]);
    check(rows.length <= 1, 'ambiguous PostgREST lock waiter');
    if (rows.length) return rows[0];
    await sleep(30);
  } while (performance.now() < deadline);
  throw new ProofFailure('missing PostgREST lock evidence for ' + relation + ' ' + mode + ' granted=' + granted);
}

// Bracket the duration of the observed relation wait on the database clock.
async function finishAccountWait(db, backend, mode) {
  let lowerMs = backend.wait_ms;
  const deadline = performance.now() + 6000;
  do {
    const sample = await one(db, `
      select (extract(epoch from clock_timestamp()) * 1000)::double precision as now_ms,
             exists(select 1 from pg_locks where pid = $1 and locktype = 'relation'
                    and relation = $2::regclass and mode = $3 and not granted) as waiting`,
      [backend.pid, ACCOUNTS, mode]);
    const elapsedMs = sample.now_ms - backend.started_ms;
    if (!sample.waiting) return { lowerMs, upperMs: Math.ceil(elapsedMs) };
    lowerMs = Math.floor(elapsedMs);
    await sleep(15);
  } while (performance.now() < deadline);
  throw new ProofFailure('accounts relation wait persisted after barrier release');
}

async function barrier(control, run) {
  const inFlight = [];
  let released = false;
  await control.query('begin');
  const release = async () => { await control.query('rollback'); released = true; };
  const start = request => { inFlight.push(request); return request; };
  try {
    await control.query("set local idle_in_transaction_session_timeout = '12s'");
    return await run(start, release);
  } finally {
    try { if (!released) await release(); }
    finally { await Promise.allSettled(inFlight); }
  }
}

async function forced(ctx, { editFirst, remove = false, unrelated = false, count = 1, global = false }) {
  const { db, control, controlPid, key } = ctx;
  const label = global ? 'global apply in flight' : (editFirst ? 'settings first' : 'apply first') + (remove ? ' / deactivate' : unrelated ? ' / unrelated insert' : ' / insert');
  const f = await seed(ctx, label, count + Number(global), remove);
  const batch = await stage(key, f, f.skus.slice(0, count), { mapped: remove });
  const globalBatch = global ? await stage(key, f, f.skus.slice(count), { global: true }) : null;
  const settingsMode = 'RowExclusiveLock';
  const applyMode = 'ShareLock';
  const editArgs = { remove, unrelated };
  const [applyReply, editReply] = await barrier(control, async (start, release) => {
    const holdStarted = performance.now();
    if (global || !editFirst) {
      await control.query('select id from public.vendor_items where id=$1 for update', [f.skus[global ? count : 0].id]);
    } else if (remove) {
      await control.query('select id from public.vendor_location_accounts where id=$1 for update', [f.accountId]);
    } else {
      await control.query('select id from public.vendors where id=$1 for update', [unrelated ? f.otherVendor : f.vendor]);
    }
    const globalRequest = global ? start(apply(key, f, globalBatch)) : null;
    const firstBlocker = global
      ? (await waiter(db, controlPid, 'RowShareLock', true, 'public.vendor_items')).pid
      : controlPid;
    const first = start(editFirst ? edit(key, f, editArgs) : apply(key, f, batch));
    const firstBackend = await waiter(db, firstBlocker, editFirst ? settingsMode : applyMode, true);
    const second = start(editFirst ? apply(key, f, batch) : edit(key, f, editArgs));
    const waitMode = editFirst ? applyMode : settingsMode;
    const secondBackend = await waiter(db, firstBackend.pid, waitMode, false);
    await release();
    const holdMs = Math.round(performance.now() - holdStarted);
    const [a, b, waitTime] = await Promise.all([first, second, finishAccountWait(db, secondBackend, waitMode)]);
    if (globalRequest) {
      success(await globalRequest, 'global fixture apply');
      await assertState(db, f, globalBatch, true);
    }
    const [applyResult, editResult] = editFirst ? [b, a] : [a, b];
    const record = { label, batchOps: count, holdMs, relation: ACCOUNTS, lockMode: waitMode, granted: false,
      waitingPid: secondBackend.pid, blockingPid: firstBackend.pid, firstBlocker,
      observedLockWaitLowerMs: waitTime.lowerMs, observedLockWaitUpperMs: waitTime.upperMs, applyRequestMs: applyResult.elapsedMs, editRequestMs: editResult.elapsedMs };
    ctx.forced.push(record);
    print(record);
    return [applyResult, editResult];
  });
  await assertEdit(db, editReply, f, editArgs);
  if (editFirst && !unrelated) {
    check(!applyReply.ok && applyReply.data?.code === 'P0001' && applyReply.data.message === 'stale_before_state:account_binding', label + ' exact stale refusal');
    await assertState(db, f, batch, false);
  } else {
    const winner = success(applyReply, label);
    const stored = await assertState(db, f, batch, true);
    const replay = success(await apply(key, f, batch), 'same-digest replay');
    check(winner?._audit === true && !replay?._audit && JSON.stringify(replay) === JSON.stringify(stored), 'exact committed replay result');
    await assertState(db, f, batch, true);
  }
}

async function timeout(ctx) {
  const { db, control, controlPid, key } = ctx;
  const f = await seed(ctx, 'accounts lock timeout', 1, false);
  const batch = await stage(key, f, f.skus);
  await barrier(control, async start => {
    await control.query('lock table public.vendor_location_accounts in row exclusive mode');
    const request = start(apply(key, f, batch));
    const wait = await waiter(db, controlPid, 'ShareLock', false);
    const reply = await request;
    check(!reply.ok && reply.data?.code === '55P03' && reply.elapsedMs >= 4900, 'five-second lock timeout (SQLSTATE ' + sqlState(reply.data?.code) + ')');
    print({ label: f.label, waiter: wait.pid, blocker: controlPid, elapsedMs: reply.elapsedMs });
    await assertState(db, f, batch, false);
  });
  success(await apply(key, f, batch), 'retry after timeout');
  await assertState(db, f, batch, true);
}

async function baseline(ctx) {
  const { db, control, controlPid, key } = ctx;
  const f = await seed(ctx, '0293 same-shop negative control', 1, false);
  const batch = await stage(key, f, f.skus);
  // The same vendor barrier is held while the two REST requests get in line.
  // The mapping points to the fixture shop where the price belongs.
  const [settings, applied] = await barrier(control, async (start, release) => {
    await control.query('select id from public.vendors where id=$1 for update', [f.vendor]);
    const first = start(edit(key, f));
    const editBackend = await waiter(db, controlPid, 'RowExclusiveLock', true);
    const second = start(apply(key, f, batch));
    const legacyBackend = await waiter(db, editBackend.pid, 'RowShareLock', true, 'public.vendors', editBackend.pid);
    const prior = await one(db, "select exists(select 1 from pg_locks where pid=$1 and relation=$2::regclass and not granted) as waiting",
      [legacyBackend.pid, ACCOUNTS]);
    check(prior?.waiting === false, '0293 apply must queue at the vendor row');
    print({ label: f.label, batchOps: 1, waitingPid: legacyBackend.pid, blockingPid: editBackend.pid, relation: 'public.vendors' });
    await release();
    return Promise.all([first, second]);
  });
  await assertEdit(db, settings, f);
  success(applied, f.label);
  await assertState(db, f, batch, true);
  print({ label: f.label, result: 'same-shop price landed after the mapping committed' });
}

async function representative(ctx, round, count) {
  const { db, key } = ctx;
  const f = await seed(ctx, 'no forced hold / run ' + round, count, false);
  const batch = await stage(key, f, f.skus);
  const editFirst = round % 2 === 0;
  const editMapping = () => edit(key, f, { unrelated: true });
  const requests = editFirst ? [editMapping(), apply(key, f, batch)] : [apply(key, f, batch), editMapping()];
  const [a, b] = await Promise.all(requests);
  const [applied, settings] = editFirst ? [b, a] : [a, b];
  success(applied, f.label);
  await assertEdit(db, settings, f, { unrelated: true });
  await assertState(db, f, batch, true);
  const record = { label: f.label, batchOps: count, startedFirst: editFirst ? 'settings' : 'apply',
    applyRequestMs: applied.elapsedMs, editRequestMs: settings.elapsedMs };
  ctx.representative.push(record);
  print(record);
}

async function retire(db, f) {
  const skuIds = f.skus.map(sku => sku.id);
  const vendors = [f.vendor, f.otherVendor];
  await transaction(db, async () => {
    await db.query("update public.vendor_import_batches set status='superseded' where vendor_id=$1 and created_by=$2 and status='staged'", [f.vendor, f.actor]);
    await db.query("select public.retire_sku_price_lane(l.sku_id,l.location_id,$3) from public.sku_price_lanes l where l.sku_id=any($1::uuid[]) and l.location_id=$2 and l.active",
      [skuIds, f.shop, f.actor]);
    await db.query("update public.vendor_location_accounts set active=false where vendor_id=any($1::uuid[]) and location_id=$2 and created_by=$3 and active",
      [vendors, f.shop, f.actor]);
    await db.query("update public.vendor_items set active=false where id=any($1::uuid[]) and vendor_id=$2 and active", [skuIds, f.vendor]);
    await db.query("update public.vendors set active=false where id=any($1::uuid[]) and created_by=$2 and active", [vendors, f.actor]);
    await db.query("update public.users set active=false where id=$1 and name=$2 and active", [f.actor, f.tag]);
    await db.query("update public.locations set active=false where id=$1 and code=$2 and active", [f.shop, f.tag]);
  });
  const row = await one(db, `
     select exists(select 1 from public.locations where id=$1 and active)
         or exists(select 1 from public.users where id=$2 and active)
         or exists(select 1 from public.vendors where id=any($3::uuid[]) and active)
         or exists(select 1 from public.vendor_items where id=any($4::uuid[]) and active)
         or exists(select 1 from public.vendor_location_accounts where vendor_id=any($3::uuid[]) and location_id=$1 and active)
         or exists(select 1 from public.sku_price_lanes where sku_id=any($4::uuid[]) and active)
         or exists(select 1 from public.vendor_import_batches where vendor_id=$5 and status='staged') as live`,
  [f.shop, f.actor, vendors, skuIds, f.vendor]);
  check(row?.live === false, 'fixture is still active after retirement');
}

async function main() {
  const args = process.argv.slice(2);
  const old = args.length === 1 && args[0] === '--baseline-0293';
  check(old || args.length === 0, 'usage: node scripts/sim/vendor-import-binding-two-sessions.mjs [--baseline-0293]');
  const target = simDatabaseTarget(process.env.SIM_DATABASE_URL);
  check(target.ok, 'SIM_DATABASE_URL does not identify the sim database');
  const key = serviceKey();
  const { default: pg } = await import('pg').catch(() => { throw new ProofFailure('install the optional pg driver locally'); });
  const config = { ...target.config, connectionTimeoutMillis: 8000, query_timeout: 12000 };
  const [db, control] = [new pg.Client(config), new pg.Client(config)];
  const ctx = { db, control, key, fixtures: [], forced: [], representative: [] };
  try {
    for (const client of [db, control]) {
      await client.connect();
      await client.query("set statement_timeout = '10s'");
    }
    const phase = old ? '0293' : '0365';
    await preflight(db, phase);
    ctx.controlPid = (await one(control, 'select pg_backend_pid() as pid')).pid;
    print({ sim: SIM_PROJECT, phase, sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() });
    if (old) {
      await baseline(ctx);
    } else {
      await forced(ctx, { editFirst: true });
      await forced(ctx, { editFirst: true, remove: true });
      await forced(ctx, { editFirst: false });
      await forced(ctx, { editFirst: false, remove: true });
      await forced(ctx, { editFirst: true, unrelated: true, count: 24 });
      await forced(ctx, { editFirst: false, unrelated: true, count: 24 });
      await forced(ctx, { editFirst: true, global: true, count: 24 });
      await timeout(ctx);
      for (let round = 1; round <= 4; round++) await representative(ctx, round, 24);
      print({
        forcedCases: ctx.forced.length,
        maxForcedHoldMs: Math.max(...ctx.forced.map(row => row.holdMs)),
        maxObservedForcedLockWaitLowerMs: Math.max(...ctx.forced.map(row => row.observedLockWaitLowerMs)),
        maxObservedForcedLockWaitUpperMs: Math.max(...ctx.forced.map(row => row.observedLockWaitUpperMs)),
        maxForcedApplyRequestMs: Math.max(...ctx.forced.map(row => row.applyRequestMs)),
        maxForcedEditRequestMs: Math.max(...ctx.forced.map(row => row.editRequestMs)),
        representativeRuns: ctx.representative.length,
        maxNoHoldApplyRequestMs: Math.max(...ctx.representative.map(row => row.applyRequestMs)),
        maxNoHoldEditRequestMs: Math.max(...ctx.representative.map(row => row.editRequestMs)),
      });
    }
  } finally {
    let failed = 0;
    for (const f of ctx.fixtures) {
      try { await retire(db, f); }
      catch (error) { failed++; console.error('fixture retirement failed for ' + f.shop + ' (SQLSTATE ' + sqlState(error.code) + ')'); }
    }
    await Promise.allSettled([control.end(), db.end()]);
    check(failed === 0, 'fixture retirement failed');
  }
  console.log('PASS sim vendor import account binding proof');
}

main().catch(error => {
  console.error('FAIL ' + (error instanceof ProofFailure ? error.message : 'unexpected error (SQLSTATE ' + sqlState(error.code) + ')'));
  process.exitCode = 1;
});
