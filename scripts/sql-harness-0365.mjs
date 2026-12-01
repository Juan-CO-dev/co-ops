/** Offline proof of 0365 using the 0293 fixture and 0294 account table DDL.
 * node scripts/sql-harness-0365.mjs
 * This synthetic single-backend fixture checks SQL behavior and catalog
 * attributes. The PostgREST lock evidence comes from the separate sim proof.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVendorImportFixture } from './sql-harness-0293.mjs';

const readMigration = (name) => readFileSync(`supabase/migrations/${name}`, 'utf8').replaceAll('\r\n', '\n');
const inbound = readMigration('0294_inbound_router.sql');
const migration = readMigration('0365_vendor_import_account_binding.sql');
const preflight = migration.match(/do \$preflight\$[\s\S]*?end \$preflight\$;/)?.[0];
assert.ok(preflight);
const staleBinding = 'stale_before_state:account_binding';
const signature = 'public.apply_vendor_import_shop(uuid,text,uuid,jsonb)';
const globalSignature = 'public.apply_vendor_import(uuid,text,uuid,jsonb)';
const ownAccount = '00101';
const excludedAccount = '00202';
const editedAccount = '00303';
const otherVendor = '00000000-0000-4000-8000-000000000006';

const { db, one, stage, apply, countPrices, shop, otherShop, vendor, actor } = await createVendorImportFixture();

async function catalog() {
  return one(String.raw`
    select prosrc, pg_get_functiondef(p.oid) as definition, proowner, provolatile,
      prosecdef, proconfig, proacl::text as acl,
      md5(regexp_replace(prosrc, '[^\x21-\x7E]+', '', 'g')) as fingerprint
    from pg_proc p where p.oid = $1::regprocedure`, [signature]);
}

async function state(batch) {
  return one(`
    select status,
      (select count(*)::int from vendor_price_history) as prices,
      (select count(*)::int from sku_price_lanes) as lanes,
      (select count(*)::int from vendor_import_applies where batch_id = $1) as claims,
      (select jsonb_agg(jsonb_build_array(source_row, kind, decision) order by source_row, kind)
        from vendor_import_observations where batch_id = $1) as decisions
    from vendor_import_batches where id = $1`, [batch.id]);
}

async function stageBinding(binding, { account = ownAccount, adapter = 'usfoods-invoice-csv' } = {}) {
  const batch = await stage();
  // Supply the persisted fields of an invoice batch while keeping the fixture's
  // existing stage RPC, before-state snapshot and proposed price.
  await db.query(`update vendor_import_batches
    set adapter = $2, account_id = $3, report = report || $4::jsonb where id = $1`,
    [batch.id, adapter, account, JSON.stringify({ account_binding: binding })]);
  return batch;
}

async function assertRefused(batch, message, label, isolation) {
  const before = await state(batch);
  assert.equal(before.status, 'staged');
  assert.equal(before.claims, 0);
  try {
    if (isolation) await db.exec('begin isolation level repeatable read');
    await assert.rejects(() => apply(batch), { code: 'P0001', message }, label);
  } finally {
    if (isolation) await db.exec('rollback');
  }
  assert.deepEqual(await state(batch), before, label);
  console.log(`ok   ${label}`);
}

function insertAccount(number, location, vendorId = vendor) {
  return db.query(`insert into vendor_location_accounts(vendor_id,location_id,account_number)
    values($1,$2,$3)`, [vendorId, location, number]);
}

async function assertPreflightRefuses(ddl, error, label) {
  await db.exec('begin');
  try {
    await db.exec(ddl);
    await assert.rejects(() => db.exec(preflight), { code: 'P0001', message: error }, label);
  } finally {
    await db.exec('rollback');
  }
  console.log('ok   preflight refuses ' + label);
}

try {
  const accountDdl = inbound.match(/create table public\.vendor_location_accounts \([\s\S]*?on public\.vendor_location_accounts\(vendor_id,location_id\) where active;/);
  assert.ok(accountDdl);
  await db.exec(accountDdl[0]);
  const rls = inbound.match(/alter table public\.vendor_location_accounts enable row level security;/);
  const policy = inbound.match(/create policy vendor_location_accounts_no_user_delete[^;]+;/);
  assert.ok(rls && policy);
  await db.exec(`${rls[0]}
    revoke all on public.vendor_location_accounts from public, anon, authenticated, service_role;
    grant select, insert, update on public.vendor_location_accounts to service_role;
    ${policy[0]}`);

  const predecessor = await catalog();
  const globalBefore = await one('select pg_get_functiondef($1::regprocedure) as definition', [globalSignature]);
  assert.equal(predecessor.fingerprint, '7736a5c688966794232ad5f860546234');
  assert.ok(migration.includes(predecessor.fingerprint));

  // Mapping the synthetic account to its original shop changes only the saved snapshot.
  const ownShopBatch = await stageBinding({ [ownAccount]: null });
  await db.exec('begin');
  try {
    await insertAccount(ownAccount, shop);
    const accepted = await apply(ownShopBatch);
    const price = await one('select location_id from vendor_price_history where id = $1',
      [accepted.ops[0].new_ids[0]]);
    assert.equal(price.location_id, shop);
    console.log('ok   0293 accepts the intended shop price after the same-shop mapping is inserted');
  } finally {
    await db.exec('rollback');
  }

  // An extra predecessor comment changes the source fingerprint without changing the contract.
  const changed = predecessor.definition.replace('declare', '/* drift fixture */\ndeclare');
  assert.notEqual(changed, predecessor.definition);
  const driftError = '0365: 0293 shop apply body, attributes or EXECUTE grants drifted';
  await assertPreflightRefuses(changed, driftError, 'predecessor body drift');
  await db.exec(changed);
  const drifted = await catalog();
  try {
    await assert.rejects(() => db.exec(migration), { code: 'P0001', message: driftError });
  } finally {
    await db.exec('rollback');
  }
  assert.deepEqual(await catalog(), drifted);
  await db.exec(predecessor.definition);
  console.log('ok   whole migration refuses predecessor body drift and preserves the drifted catalog');

  await assertPreflightRefuses('grant execute on function ' + signature + ' to authenticated',
    driftError, 'authenticated EXECUTE');
  await assertPreflightRefuses('alter function ' + signature + ' security invoker', driftError, 'SECURITY INVOKER');
  await assertPreflightRefuses('alter function ' + signature + ' stable', driftError, 'STABLE');
  await assertPreflightRefuses("create function public.apply_vendor_import_shop(uuid) returns int language sql as 'select 1'",
    '0365: expected exactly the 0293 shop apply signature', 'second overload');

  const visibilityError = '0365: shop apply definer must see every account mapping';
  await assertPreflightRefuses('alter table public.vendor_location_accounts force row level security',
    visibilityError, 'forced account RLS');
  const bypassDefiner = 'create role binding_definer_fixture bypassrls; ' +
    'alter function ' + signature + ' owner to binding_definer_fixture;';
  for (const privilege of ['select', 'update']) {
    await assertPreflightRefuses(
      bypassDefiner + ' grant ' + privilege + ' on public.vendor_location_accounts to binding_definer_fixture',
      visibilityError, 'BYPASSRLS definer with only ' + privilege.toUpperCase());
  }
  await db.exec('begin');
  try {
    await db.exec(bypassDefiner + ' grant select, update on public.vendor_location_accounts to binding_definer_fixture');
    await db.exec(preflight);
  } finally {
    await db.exec('rollback');
  }
  assert.deepEqual(await catalog(), predecessor);
  console.log('ok   preflight accepts BYPASSRLS definer with SELECT and UPDATE');

  const indexError = '0365: expected valid unique vendor_location_accounts_active_number_ix';
  const dropIndex = 'drop index public.vendor_location_accounts_active_number_ix';
  await assertPreflightRefuses(dropIndex, indexError, 'missing active-number index');
  await assertPreflightRefuses(dropIndex + '; create index vendor_location_accounts_active_number_ix ' +
    'on public.vendor_location_accounts(vendor_id, account_number) where active',
  indexError, 'non-unique active-number index');
  assert.deepEqual(await catalog(), predecessor);
  await db.exec(migration);

  const installed = await catalog();
  const additions = /[ \t]*-- 0365 binding begin\n[\s\S]*?^[ \t]*-- 0365 binding end\n/gm;
  const normalizedBody = installed.prosrc.replaceAll('\r\n', '\n');
  assert.equal(Array.from(normalizedBody.matchAll(additions)).length, 2);
  assert.equal(normalizedBody.replace(additions, ''), predecessor.prosrc.replaceAll('\r\n', '\n'));
  assert.equal(installed.provolatile, 'v');
  assert.equal(installed.prosecdef, true);
  assert.deepEqual(installed.proconfig, ['search_path=pg_catalog, public']);
  assert.equal(installed.proowner, predecessor.proowner);
  assert.equal(installed.acl, predecessor.acl);
  assert.deepEqual(await one('select pg_get_functiondef($1::regprocedure) as definition', [globalSignature]), globalBefore);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    const { allowed } = await one("select has_function_privilege($1, $2, 'EXECUTE') as allowed", [role, signature]);
    assert.equal(allowed, role === 'service_role');
  }
  assert.equal((await one(`
    select exists (
      select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid=$1::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE'
    ) as allowed`, [signature])).allowed, false);
  console.log('ok   installed body, metadata and global writer retain 0293 fidelity');

  await db.query('insert into vendors(id) values($1)', [otherVendor]);
  await db.exec('set role service_role');
  await insertAccount(ownAccount, shop);
  await assertRefused(ownShopBatch, staleBinding, '0365 refuses the identical stale same-shop snapshot');
  const firstMapping = await stageBinding({ [ownAccount]: shop, [excludedAccount]: null });
  await insertAccount(excludedAccount, otherShop);
  await assertRefused(firstMapping, staleBinding, 'new mapping for an excluded key leaves the import staged');

  const oldNumber = await stageBinding({ [ownAccount]: shop, [excludedAccount]: otherShop });
  const newNumber = await stageBinding({ [ownAccount]: shop, [editedAccount]: null });
  await db.query(`update vendor_location_accounts set account_number = $3
    where vendor_id = $1 and account_number = $2 and active`, [vendor, excludedAccount, editedAccount]);
  await assertRefused(oldNumber, staleBinding, 'editing X to Y refuses the former X mapping');
  await assertRefused(newNumber, staleBinding, 'editing X to Y refuses the formerly unmapped Y key');

  const deactivated = await stageBinding({ [ownAccount]: shop, [editedAccount]: otherShop });
  await db.query(`update vendor_location_accounts set active = false
    where vendor_id = $1 and account_number = $2 and active`, [vendor, editedAccount]);
  await assertRefused(deactivated, staleBinding, 'deactivating an account invalidates its stored location');

  for (const [label, binding, options] of [
    ['missing binding', undefined],
    ['null binding', null],
    ['empty binding', {}],
    ['array binding', [ownAccount]],
    ['scalar binding', ownAccount],
    ['missing retained key', { [excludedAccount]: null }],
    ['missing account id', { [ownAccount]: shop }, { account: null }],
    ['wrong retained shop', { [ownAccount]: otherShop }],
    ['numeric value', { [ownAccount]: shop, [excludedAccount]: 1 }],
    ['boolean value', { [ownAccount]: shop, [excludedAccount]: false }],
    ['nested value', { [ownAccount]: shop, [excludedAccount]: {} }],
    ['stored binding on another adapter', { [ownAccount]: null }, { adapter: 'harness' }],
  ]) {
    await assertRefused(await stageBinding(binding, options), staleBinding, label);
  }

  const selected = await stageBinding({ [editedAccount]: null, [ownAccount]: shop });
  await insertAccount(editedAccount, otherShop, otherVendor);
  await insertAccount('101', otherShop);
  await assertRefused(selected, 'isolation_not_read_committed', 'repeatable read refuses before the account lock', true);

  // A valid UUID value and a JSON null survive the canonical JSONB read. The
  // unrelated vendor and the unpadded account number do not match either key.
  await db.exec("set lock_timeout = '1400ms'");
  const priorTimeout = await one('show lock_timeout');
  const prices = await countPrices();
  await db.exec('begin');
  const winner = await apply(selected);
  assert.deepEqual(await one('show lock_timeout'), priorTimeout);
  await db.exec('commit');
  const stored = (await one('select result from vendor_import_applies where batch_id=$1', [selected.id])).result;
  assert.deepEqual(winner, { ...stored, _audit: true });
  assert.equal(stored.ops.length, 1);
  assert.deepEqual(await one(`select location_id, recorded_by from vendor_price_history where id = $1`,
    [stored.ops[0].new_ids[0]]), { location_id: shop, recorded_by: actor });
  assert.equal(await countPrices(), prices + 1);

  // Stage a fresh invoice binding each time to capture the latest price and
  // exercise the account lock. The sim two-session script proves the temporary 5000 ms value.
  for (const timeout of ['0', '5000ms', '8s']) {
    const batch = await stageBinding({ [editedAccount]: null, [ownAccount]: shop });
    await db.exec(`set lock_timeout = '${timeout}'`);
    const callerTimeout = await one('show lock_timeout');
    await db.exec('begin');
    assert.equal((await apply(batch))._audit, true);
    assert.deepEqual(await one('show lock_timeout'), callerTimeout);
    await db.exec('commit');
    console.log(`ok   binding apply succeeds and restores caller lock_timeout ${timeout}`);
  }

  await db.query(`update vendor_location_accounts set active = false
    where vendor_id = $1 and account_number = $2 and active`, [vendor, ownAccount]);
  const applied = await state(selected);
  assert.equal(applied.claims, 1);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(await apply(selected), stored);
  await assert.rejects(() => apply(selected, undefined, { digest: 'f'.repeat(64) }),
    { code: 'P0001', message: 'batch_already_applied' });
  assert.deepEqual(await state(selected), applied);
  console.log('ok   scoped leading-zero keys and JSON null permit one write; committed result replays after mapping changes');

  const anotherAdapter = await stage(shop, null, { unit_price: 13, effective_date: '2026-11-06' }, null, '2026-11-06');
  assert.equal((await apply(anotherAdapter))._audit, true);
  const global = await stage(null);
  const globalResult = await apply(global, 'apply_vendor_import');
  assert.equal((await one('select location_id from vendor_price_history where id=$1', [globalResult.ops[0].new_ids[0]])).location_id, null);
  console.log('ok   shop adapter without a stored binding and global apply retain their prior behavior');
  console.log('PASS 0365: in-memory SQL regression checks');
} finally {
  await db.close();
}
