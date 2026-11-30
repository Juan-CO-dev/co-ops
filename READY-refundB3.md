# Catering refund digest B3 · fix round 1

CC's PP1–PP4 fixes are based on `f82a9176` on `feat/catering-refund-b3`. The final code commit is `1e3f6292`. The runbook gives Juan the activation and rollback steps. The digest switch defaults to OFF.

| Ruling | Change | Offline proof |
|---|---|---|
| PP1 | Paused or limited observation and paused notices appear only for shops with positive refund dollars that day. Dated and standing issues remain visible at zero dollars. | `tests/report-digests-refunds-compose.test.ts` covers zero-dollar observed successes and a two-shop digest with money in just one shop. English and Spanish HTML and text are checked. Twelve test cases failed on the original behavior. |
| PP2 | The server passes the same `cateringRefundsOn` setting used by the quotes page into the live digest. With the panel off, staff are directed to the person who issued the refund in Stripe. Refund sections omit the panel navigation in that configuration. | The loading test exercises `buildIO` with the digest on and the panel in both states. The composer test covers the 14 affected issue types, singular and plural, in English and Spanish HTML and text. The pinned digest-OFF snapshots still pass. |
| PP3 | The runbook assigns turn-on to Juan after B1's first complete scan and after the legacy digest covers its last ET day. It gives staff a specific action for a possible duplicate, a voided payment retaining its checkout session and a quote moved between shops. | Read back the turn-on sequence against the B1 inventory sign-off and the digest's previous-ET-day window. The Monday scan example identifies Wednesday as the first eligible B3 digest. |
| PP4 | The SQL harness calls the installed RPC as `service_role` with the app's four named JSON arguments. PostgreSQL decodes the mixed shop IDs and JSON null as `uuid[]`. | The unassigned quote's one $17.50 refund appears only in the NULL bucket. Omitting NULL removes that bucket and preserves both assigned-shop totals. Migration 0120 requires a quote location, so this forward-compatibility fixture relaxes that constraint inside a rolled-back PGlite transaction. Migration 0364 has no diff. |

## Verification

- `node scripts/sql-harness-0364.mjs` reached `PASS PP4` and `PASS 0364`. Both migration tests passed on the final fixture.
- The focused Vitest run passed all 104 tests in the compose, loading and send files. The 271-file regression run and final-file retry together give 7,047 passing and two failing tests. The first pass included the earlier PP4 fixture, which failed on 0120's quote-location constraint. The remaining failures in `people-chunkE-review` and `pm-criteria` reproduce on retry. Both launch the unchanged `tsx` CLI. Windows reports `uv_os_get_passwd ENOMEM` before the application starts, also reproducible with Node's native `os.userInfo()`.
- `NODE_OPTIONS=--max-old-space-size=8192 node node_modules/typescript/bin/tsc --noEmit --tsBuildInfoFile tmp/b3-fix1.tsbuildinfo` exited 0. Changed-file ESLint exited 0. Its three warnings state that the two JSON dictionaries and the Markdown runbook have no matching ESLint configuration.

- The local Next.js production build passed. The three landing Playwright specs importing the dictionaries ran against that build. The normal web-server setup hit Git's ownership check while preparing the separate nearby-store fixture. These specs use the ordinary landing servers, so the retry reused the build and omitted the unused fixture. Of 178 browser cases, 173 passed immediately and four more passed on a serial retry. One WebKit 1920×1080 field-guide scroll case timed out again at its own 120-second limit. The landing code, tests and all dictionary entries outside the refund namespace match the base.
- The three additional direct-import journey specs (opening, ordering/receiving and top-bar navigation) require a leased sim and authenticated fixtures. They were outside the offline run.

## Follow-up and rollback

Per-quote navigation remains a P3. Panel-enabled summaries link to the quotes list and carry counts without order IDs. Mirror and occurrence rows committed between the app's composition time and the RPC snapshot can affect a status count. The dollar query enforces its recorded-time cutoff.

PostgREST transport and the live sim journeys remain with CC. The PP4 test covers PostgreSQL's JSON decoding and the installed reader in PGlite. To roll back digest activation, Juan unsets `CATERING_REFUND_DIGEST` before the next run.

The dedicated worktree's index lives outside its writable root. The fix commits use a second local Git index in the worktree. The incremental bundle `refund-B3-fix1.bundle` carries `refs/heads/feat/catering-refund-b3` and requires base `f82a9176`.
