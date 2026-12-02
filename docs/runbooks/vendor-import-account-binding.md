# Shop invoice account binding (0365)

CC runs the two-session proof on sim before requesting Juan's L4 decision. The migration takes effect as soon as it commits. It re-emits `apply_vendor_import_shop(uuid,text,uuid,jsonb)` from 0293 and checks every account saved during staging, including excluded invoice lines.

## Lock order and wait budget

A new claim takes the batch row, then a qualifying shop invoice takes `SHARE` on `vendor_location_accounts`, reads the active mappings in a separate statement at READ COMMITTED, locks the vendor, locks SKUs in UUID order, and locks its price lanes. The apply writes history, decisions, batch status and claim result in the same transaction. A committed same-digest retry returns the stored result before the table lock. Other adapters enter the guard if their report contains `account_binding`.

Settings prechecks finish in separate requests. Its INSERT takes accounts-table `ROW EXCLUSIVE` before the vendor FK key-share check. Its conditional UPDATE takes the same table lock before locking the account row. A future account writer must keep this order. A global apply holds the vendor and SKU locks without requesting the accounts table. It can delay an insert's FK check and thereby queue a shop apply for another vendor. On the build base the only operational account writer is `lib/admin/inbound-settings.ts`. Inspect deployed triggers and FK actions on sim for any additional writer before sign-off.

Acquisition of the accounts-table lock uses the caller's lock timeout if it is nonzero and under 5000 ms, or 5000 ms otherwise. The function restores the caller's previous setting before the mapping read. The original statement timeout can expire sooner. Once obtained, SHARE lasts until transaction end, including time waiting on a SKU, vendor or lane. Concurrent qualifying applies can hold SHARE together. VACUUM, ANALYZE and CREATE INDEX CONCURRENTLY can conflict with SHARE. Schedule manual maintenance on this table outside invoice-import hours. Autovacuum can also delay acquisition, particularly anti-wraparound work.

## Sim evidence required for merge

Recorded 2026-12-02 at pinned SHA 47870ff1: fingerprints 7736a5c688966794232ad5f860546234 before and 8bc3877b85d673b9f7e504acac2609bf after, on sim and prod. Seven forced cases, max forced hold 508 ms, max observed forced lock wait 49–104 ms.

The sim runner requires the optional Node `pg` client, `SIM_DATABASE_URL` for the control connection, and `SIM_SUPABASE_SERVICE_ROLE_KEY` for the API requests. CC runs `node scripts/sim/vendor-import-binding-two-sessions.mjs --baseline-0293` before installing 0365 and `node scripts/sim/vendor-import-binding-two-sessions.mjs` afterward. The expected normalized fingerprints are `7736a5c688966794232ad5f860546234` before installation and `8bc3877b85d673b9f7e504acac2609bf` afterward.

Each fixture leaves a temporary active synthetic owner in sim until cleanup. A hard kill can leave fixture rows behind. Use the `SIM-0365-` tag and the printed fixture IDs to identify residue.

Use synthetic fixtures and the real PostgREST paths. Capture the effective PostgREST `transaction_isolation`, `statement_timeout` and `lock_timeout` for `service_role` on sim. A control session's settings alone do not establish the API request's settings. CC reads the corresponding settings on prod. Include the migration predecessor and installed fingerprints, pinned code SHA, batch and operation counts, repetitions, granted modes, blocking and waiting PIDs, forced-hold duration, and maximum wait in milliseconds. Retain only synthetic identifiers. Record forced waits separately from representative timings. For each forced wait the observer records the last time it saw the waiter and the first time it saw the lock clear. Report the resulting lower and upper bounds. Unforced trials report request duration as an upper bound on lock wait. The script prints role overrides and control-session defaults separately. CC verifies the effective API settings before filling in the table.

| Evidence to attach to the PR and plan | Required observation | Measured value |
| --- | --- | --- |
| Pre-0365 control | 0293 accepts the price on its own shop after its initially unbound account becomes mapped there | PASS 2026-12-02 on sim: apply waited on `public.vendors` (waiter 1751356, blocker 1751355); same-shop price landed after the mapping committed |
| Writer first, insert and deactivation | Apply waits for the writer on the accounts relation in ShareLock, rereads after commit, and refuses the stale binding with zero price, lane or claim writes | PASS: ShareLock ungranted, blocker = writer backend. Insert: hold 316 ms, wait 18–50 ms. Deactivate: hold 190 ms, wait 16–47 ms |
| Apply first, insert and deactivation | Writer waits for apply on the accounts relation in RowExclusiveLock. One price commits and same-digest replay returns its stored result | PASS: RowExclusiveLock ungranted, blocker = apply backend. Insert: hold 195 ms, wait 13–49 ms. Deactivate: hold 188 ms, wait 29–65 ms |
| Representative multi-SKU apply and unrelated-vendor settings edit | Maximum measured wait in each direction without an artificial hold | PASS, 24 ops. Forced unrelated insert: settings-first wait 15–52 ms, apply-first 49–104 ms. 4 runs with no hold (alternating first): apply ≤132 ms, edit ≤140 ms request time (upper bound on wait) |
| Global apply in flight, settings insert, shop apply | Hold a SKU row so global apply waits while holding the vendor row. The settings insert for that vendor waits on its FK check while holding RowExclusiveLock on accounts. Measure the shop apply's ShareLock wait on accounts until the insert clears | PASS: hold 508 ms; shop apply ShareLock wait 31–67 ms behind the insert backend. Lock-timeout case: accounts wait gave up at 5093 ms (5 s clamp) |
| API role settings | Effective statement and lock timeouts on sim and prod, plus READ COMMITTED isolation | Sim and prod identical (CC readback 2026-12-01/02): authenticator statement_timeout=8s, lock_timeout=8s; authenticated 8s; anon 3s; read committed |

For the forced cases, require an ungranted relation lock on the accounts table in the expected mode and `pg_blocking_pids` naming the other API backend. A tuple or transaction-ID wait alone fails the proof. The writer-first first insert must refuse through PostgREST. Run only one digest at a time per batch. Missing measurements or an incorrect state, wait or blocker keeps the PR off the merge queue.

## Apply and readback

1. On sim, inspect the 0294 active account-number and shop indexes, triggers and FK actions. Run the readback below before migration. Require one overload, the predecessor hash pinned in 0365, a volatile security definer with the pinned search path, the restricted ACL, visibility of every mapping, and the valid unique active-number index. Verify the negative control on 0293 before applying 0365 to sim.
2. Apply the reviewed 0365 file on sim and run the post-migration matrix through PostgREST. Attach the measured evidence above. CC gates the pinned SHA and obtains Juan's approval to ship this always-active guard and apply it on prod.
3. CC repeats the preflight readback on prod, applies 0365 in one transaction, and repeats the query. Compare the installed hash with the hash computed from the reviewed 0365 body. Check the ledger version and name and stamp the migration header with its actual prod apply date, retaining the authoring gate. The application retains its precheck across deploy order.

```sql
select p.oid::regprocedure as signature, count(*) over () as overloads,
       md5(regexp_replace(p.prosrc, '[^\x21-\x7E]+', '', 'g')) as fingerprint,
       p.prosecdef, p.provolatile, p.proconfig, p.proacl,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_exec,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_exec,
       p.proowner::regrole as function_owner, a.relowner::regrole as accounts_owner,
       r.rolbypassrls, a.relforcerowsecurity,
       (not a.relforcerowsecurity and (p.proowner = a.relowner or (
         r.rolbypassrls
         and has_table_privilege(p.proowner, 'public.vendor_location_accounts', 'SELECT')
         and has_table_privilege(p.proowner, 'public.vendor_location_accounts', 'UPDATE')
       ))) as sees_mappings,
       exists (
         select 1 from pg_index i join pg_class ix on ix.oid = i.indexrelid
         where i.indrelid = a.oid
           and ix.relname = 'vendor_location_accounts_active_number_ix'
           and i.indisvalid and i.indisunique and i.indnkeyatts = 2
           and pg_get_indexdef(i.indexrelid, 1, false) = 'vendor_id'
           and pg_get_indexdef(i.indexrelid, 2, false) = 'account_number'
           and pg_get_expr(i.indpred, i.indrelid) = 'active'
       ) as valid_unique_active_number_index
from pg_proc p join pg_roles r on r.oid = p.proowner
cross join pg_class a
where p.pronamespace = 'public'::regnamespace and p.proname = 'apply_vendor_import_shop'
  and a.oid = 'public.vendor_location_accounts'::regclass;
```

## Failure and rollback

A failed preflight aborts the transaction. Read back the predecessor fingerprint and investigate the discrepancy. A lock or statement timeout, a deadlock (40P01), a serialization failure (40001) or the `isolation_not_read_committed` refusal during apply rolls back the transaction and leaves the batch staged for retry (503 `import_unavailable`). A binding refusal rolls back pricing writes and the claim. The app retires the staged batch and requires re-staging after a successful retirement.

If the installed guard must be withdrawn, CC obtains Juan's approval for a reviewed forward migration. Check the installed 0365 fingerprint first, restore the exact 0293 shop function and grants, then verify the predecessor fingerprint and ACL. The app precheck remains active, and future applies would again have the precheck-to-write race. Existing history and committed claim results need no correction as part of that rollback.
