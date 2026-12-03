# Catering refunds (in-app Stripe refunds)

Owner: CC (sim and prod applies, the merge), Juan (every prod act, the switch, the Stripe Dashboard checks below).

**State.** Everything here is DARK. The switch is the server env `CATERING_REFUNDS=1`; it is unset everywhere. With it
unset no refund UI is rendered and no refund route does any refund work, whatever migrations are applied and whoever is
signed in: a signed-in, same-origin request is answered 503 `refunds_off` before its body is read. (The two checks that
come before the switch still answer first: a cross-origin POST is 403, and a request with no session is 401.)
Part B1 adds a second switch, `CATERING_REFUNDS_OBSERVE=1`, also unset everywhere: see "Part B1: the Stripe mirror
(0359)" below.

| Build | What | Migration |
|---|---|---|
| #638 (merged) | The refund step on a rejected / cancelled / lost order: reserve, send to Stripe, retry, release | 0357, APPLIED TO PROD 2026-11-25 UTC |
| Round 2, Part A | GM and AGM may refund, at a shop they belong to | 0358, APPLIED TO SIM 2026-11-26 UTC (version 20261126055240); APPLIED TO PROD 2026-11-27 UTC (version 20261127204650) |
| Part B1 (this runbook's PR) | The Stripe mirror: figures read from Stripe, one send per press, staff resolve an unconfirmed send | 0359, NOT YET APPLIED (sim first, then prod on Juan's word; see "Part B1: the Stripe mirror (0359)") |
| Part B2 (this runbook's B2 PR) | Customer refund receipts and staff refund notices (failed / canceled refunds included) | 0362, NOT YET APPLIED (sim first, then prod on Juan's word; see "Part B2: customer and staff refund email (0362)") |
| Part B3 | Catering refund figures and staff follow-up in the daily digest | 0364 authored. Independent digest switch ships OFF. |

## Who may refund

Juan 2026-11-25: GM and AGM too.

| Role | Where |
|---|---|
| Owner, CGS | Any shop |
| MoO, catering manager, GM, AGM | Only a shop where they hold an ACTIVE membership |
| Everyone else (prep manager, social media manager, shift lead and below) | Never |

It is a ROLE list, never a level: level 6 also holds the prep manager and the social media manager, who stay out.

Every refunder goes through the same gates. Confirm asks for a fresh password (Tier B). Retry, Check Stripe and Release
ask for none and follow the same role list. Each reserved refund writes a destructive `catering.refund.request` audit
row naming who, how much and why. (With 0359 and its code, Part B1 changes this: the Retry button is gone, Check Stripe
asks for no password, and Release and Attach need a fresh password and a MoO, Owner or CGS. See Part B1.)

### The rule has two homes, held equal by a test

| Home | Where | Checks |
|---|---|---|
| App | `REFUND_ROLES` / `canRequestRefund` (`lib/catering/refunds-shared.ts`), with `lockLocationContext` in `actorMayRefund` (`lib/catering/refunds.ts`) | The session's role and shops, before the database is asked |
| SQL | `catering_refund_actor_ok(actor, shop)` (0357, re-emitted by 0358) | The locked `users` row (active) and an active `user_locations` row, under the reserve's locks and again on every retry |

`tests/catering-refund-0358-migration.test.ts` fails when the two lists differ. A change to who may refund is a new
migration that re-emits `catering_refund_actor_ok` FROM 0358, plus the app list, in one PR.

The SQL rule reads the database, not the session. A person whose membership was switched off, who was moved to another
shop, deactivated or demoted since they signed in is refused by the reserve (403) even while their session still says
otherwise.

Another shop's order, for anyone below owner / CGS, in the order the gates run:

1. A role outside the list is 403 `forbidden` at the route, whatever shop the order belongs to.
2. On Confirm, a role in the list without a fresh password is 403: `step_up_required` when the session was never
   unlocked, `step_up_stale` when an earlier unlock has aged out.
3. Then the order is looked up, and a shop the person does not belong to is 404 `not_found`: it is never said that the
   order exists. The same on Retry / Release (which have no step 2), and on the panel's read.

So a GM or AGM of another shop gets a 404, never a refund, and never a 403 that would confirm the order is real.

## Applying 0358 (CC)

`supabase/migrations/0358_catering_refund_roles.sql` re-emits ONE function and touches nothing else: no table, column,
trigger, policy or row. It takes no table lock.

1. **Read-only pre-flight.** The live body must still be 0357's:
   `select md5(regexp_replace(prosrc, '[^\x21-\x7E]+', '', 'g')) from pg_proc where oid = 'public.catering_refund_actor_ok(uuid, uuid)'::regprocedure;`
   → `e33880cdb5aab577a829ef45c2afa61a`. Any other value: stop. The file refuses by name too (a later definer exists),
   and it also compares a second, exact fingerprint that sees a change inside a string literal (the file header has
   that query).
2. **Sim first:** dry run (the file without its `commit`, rolled back), then apply. Done 2026-11-26 UTC: `schema_migrations` version 20261126055240, verify clean, nothing outside the one function changed.
3. **Prod on Juan's word.** Dry run first. The file's own assertions also check that 0357's other privileges are still
   as 0357 left them, by the WHOLE ACL: on the six functions nobody but the owner and `service_role` holds anything; on
   the two tables, the owner aside, exactly `service_role` SELECT and 0357's nine UPDATE columns. A database that has
   drifted (another role, a grant option, a changed guard trigger) is refused by name and nothing is changed. An
   unexpected grant is never revoked silently: a person finds out who made it. Done 2026-11-27 UTC: `schema_migrations`
   version 20261127204650.
4. **Verify:** the same query answers `4076029ec89d7b777af23ff3d8fcbdee`; `has_function_privilege` on the function is
   false for `anon` and `authenticated`, true for `service_role`.
5. **Stamp the header** under the gate line: `-- APPLIED TO PROD <date> (schema_migrations version <v>, name '0358_catering_refund_roles')`.

### Deploy order

Either order is safe. Nothing opens until BOTH are in, and the switch is off regardless.

| App | SQL rule | A member GM / AGM |
|---|---|---|
| Old | 0357 | Refused by the app (today) |
| Old | 0358 | Refused by the app, before the database is asked |
| New | 0357 | The app lets them through and the reserve answers `forbidden` → 403. With the switch on, the panel would show the Refund button and the press would fail until 0358 is applied, with a message that names their own role. Apply 0358 before the switch. |
| New | 0358 | May refund |

Pinned by `tests/catering-refund-deploy-order.test.ts`.

### Rollback

Reverting the APP change alone withdraws the permission: the SQL rule is reachable only through service-role code that
checks the app's list first. To restore the SQL rule too, write a NEW migration that re-emits the function with 0357's
body (kept verbatim in `scripts/sql-harness-0358.mjs`, which proves it restores 0357's fingerprint). No data is
involved. Never edit 0357 or 0358.

## Before `CATERING_REFUNDS=1`: Juan's checklist

**The switch stays off until every line below is confirmed in writing, per Stripe account.** These lines gate the
already-merged #638 as much as round 2: ANY refund the app makes triggers Stripe's own behaviour, and the app cannot
stop an email Stripe sends.

"Each Stripe account" = the shared account and every shop that has its own key pair
(`STRIPE_SECRET_KEY__<locations.code>`).

| # | Who | Check |
|---|---|---|
| 1 | Juan | **Stripe's own refund emails.** In each account, Dashboard → Settings → Business → Customer emails → under Payments → **Refunds** (the refunds page calls the setting "Email customers for refunds"). It must be **off**, or Juan accepts in writing that Stripe will email the customer about a refund on its own. |
| 2 | Juan | **Payment methods.** In each account, the methods Checkout can offer. For a method "without native refund support" (bank transfers and similar) Stripe emails the customer to ask for bank details when a refund is made. Turn those methods off, or accept it in writing. |
| 3 | Juan | **Record both answers per account in the table below, with the date.** |

| Stripe account | 1. Refund emails (off / accepted) | 2. Payment methods (none of that kind / accepted) | Date | Who |
|---|---|---|---|---|
| Shared | | | | |
| (each shop with its own keys) | | | | |

**Do not turn the switch on with #638 and Part A alone.** A refund that Stripe later fails or cancels is not handled
until Part B: the payment would keep saying "refunded" and nobody would be told. Only Juan can decide otherwise, in
writing, and lines 1 to 3 gate the switch either way.

### What Stripe says (official docs, fetched 2026-11-26)

Refund emails, https://docs.stripe.com/refunds ("Refund requests"):

> "If all of the following conditions apply, Stripe sends an email to your customer notifying them of the refund:"
> "The original charge was created on a customer in your Stripe account." / "The customer has a stored email address." /
> "You enabled **Email customers for refunds** in the Dashboard."

Receipts, https://docs.stripe.com/receipts ("Automatically send receipts", "Before you begin"):

> "Automatic receipts are available for payments and refunds."
> "In the Dashboard, open **Settings** > **Business** > Customer emails." / "Under **Payments**, turn on **Successful payments** or **Refunds**."
> "Stripe uses the payment's receipt email address if one is set, and otherwise uses the email address of the payment's Customer. A Customer object isn't required."
> "Test payments don't trigger automatic receipt emails"

Refunds that need the customer to act, https://docs.stripe.com/refunds ("Refunds that require action"):

> "For some payment methods without native refund support (for example, Konbini, PromptPay, Boleto, and bank transfers),
> Stripe needs to collect bank account details from your customer before it can process the refund. In these cases, the
> refund enters the `requires_action` status and Stripe emails your customer to request their bank information."

A refund that fails, https://docs.stripe.com/refunds ("Handle failed refunds"):

> "In the rare instance that a refund fails, Stripe notifies you using the `refund.failed` event" /
> "If this occurs, you need to arrange an alternative way to provide your customer with a refund."

**UNVERIFIED (no official sentence found, so it is checked by hand in line 1 and nothing here assumes it):**

- Whether Stripe's refund email reaches a customer who paid through Checkout as a guest. Our checkout creates no
  Customer and passes the customer's email. The two pages above do not agree on whether a Customer is required, and
  test mode sends no automatic receipt, so a test cannot settle it.
- Whether the refunds page's "Email customers for refunds" and the receipts page's "Refunds" toggle are one setting.
  The pages use both names and neither says. Check every refund-email control the account's Customer emails page shows.

## Part B1: the Stripe mirror (0359)

Migration `supabase/migrations/0359_catering_refund_mirror.sql`. Plan: `PLAN-refundB1v2.md` (sections 0-11 and CC's
rulings T1-T9 in section 15). Pinned by `tests/catering-refund-runbook.test.ts`.

What B1 does, in one paragraph. Stripe is the truth. B1 keeps a copy of every Stripe refund on a catering payment
(the mirror) and shows a payment's figures only when its last full read of Stripe is recent and nothing has changed
since. No figure means no Refund button. A refund press sends exactly ONE request to Stripe and never sends it again.
If Stripe's answer does not confirm the refund, the refund is "unconfirmed": its amount stays held, and a person
resolves it (below). **B1 never writes a table or column main reads for its own logic.** Main's webhook stays the only
writer of the payment's status and of the refund events. The named audit appends are aside: `catering.refund.request`,
`catering.refund.release`, `catering.refund.attach`, `catering.refund.stripe_result` and the cron heartbeat.

### 1. State and the two switches

`CATERING_REFUNDS_OBSERVE` is the env switch for reading Stripe. Beside it, the database records whether the operator
turned observation ON (step 3). The env switch decides whether B1 makes GETs; the database record decides whether any
figure can be shown.

| `CATERING_REFUNDS_OBSERVE` | `CATERING_REFUNDS` | Behaviour |
|---|---|---|
| unset | unset | **Main, byte for byte, on every existing path.** The new cron answers `skipped` with no client; the inventory page is `notFound()`; nothing of B1 runs, and B1 writes no table or column main reads. |
| 1 | unset | GETs only, and only once ON is recorded (until then the sweep answers `observe_not_recorded` and makes no GET): the sweep mirrors every settled Stripe catering payment; the inventory page works. Existing refund routes still answer 503 `refunds_off`; no panel; the webhook is main's. No money can move. |
| 1 | 1 | + the panel, Check Stripe, Attach, Release. A create also needs F4 (the database) and `REFUND_PARTS_BUILT` (the build) to say B2 and B3 are in: until then `refunds_not_activated`. |
| unset | 1 | The panel reads stored state; every payment reads `paused` at once if OFF was recorded, and within 60 minutes of the last claim if it was not (no figure, no button); every create, check, attach and release is 503 `refunds_unavailable`. Nothing is sent. |

Both unset = main byte for byte. Turning either switch OFF drains nothing.

Both switches are unset everywhere today. Turning either one on is a live switch: it needs Juan's word.

### 2. Applying 0359 (CC; sim first, then prod on Juan's word)

**Precondition: every old sender is retired.** `CATERING_REFUNDS` has been unset in every serving deployment for longer
than 15 minutes (longer than a function can live). The file checks what it can from the rows: it refuses while a 0357
claim is live, or while a `pending` / `submitted` request row was touched in the last 15 minutes. It cannot see a
deployment, so the 15 minutes are CC's to confirm. The file withdraws the old sender's grants, which stops a NEW
reserve or claim; it cannot recall a main invocation that already claimed. Such a row has an attempt on it, so 0359
treats it as possibly sent: it stays reserved, a read finds its refund by our request id, or a person attaches or
releases it (step 6). A main deployment with the switch ON can still make Stripe GETs from its read surfaces.

1. **Sim only, first:** the guarded reset of the old 0359 (it refuses unless the old tables are empty; it also puts
   the cron lease back as 0343 left it). Log it in READY.
2. **Read-only pre-flight.** Confirm the precondition above. The file's own pre-flight refuses by name and changes
   nothing: already applied; a dependency missing; any object of the old 0359; a cron lease that is not 0343's; a body
   it re-emits or relies on that is not its source file's (both fingerprints); 0357's ACLs; an old sender that may
   still be alive; two `pending` rows on one payment; an attempted row whose payment has no PaymentIntent.
3. **Dry run** (the file without its `commit`, rolled back). Then **apply**.
4. **Verify.** The file's assertions ran before its commit. Check: the three new tables exist and hold the one
   observation row; `select public.catering_refund_parts_ready();` answers false; a re-apply refuses
   `0359: already applied`. On sim, also run the two-session lock proof `scripts/sim/refund-0359-lock-check.mjs`.
5. **Stamp the header** under the gate line:
   `-- APPLIED TO PROD <date> (schema_migrations version <v>, name '0359_catering_refund_mirror')`, and this runbook's
   state table, in the same PR or the next one.

**Locks.** `catering_refund_requests` ACCESS EXCLUSIVE (taken first, once). SHARE ROW EXCLUSIVE on `catering_payments`
and `users` (the new foreign keys). `stripe_events` and `cron_route_leases` are not locked or touched.

**Deploy order: safe both ways,** because both switches stay unset during either.

| App | Schema | Result |
|---|---|---|
| Main | 0359 applied | Main's old sender has lost its grants; with `CATERING_REFUNDS` unset it calls nothing. |
| B1 | 0359 not applied | With both switches unset nothing of B1 runs. With a switch on, every B1 call answers 503 `refunds_unavailable` and the sweep writes a `cron.failure`; nothing falls back to the old sender. |

**Rollback.**
- While the mirror and state tables are empty and no request row is armed: a NEW reviewed migration that drops the
  functions, the three tables, the eight columns and the index, re-emits 0357's guard and restores 0357's grants.
- After observation has run (rows exist): both switches off + revert the PR. The schema stays and nothing reads it.
  Removing it is a separately reviewed migration.

### 3. Turning observation on and off (needs Juan's word: a live switch)

**Turn-on, EVERY time, in this order:**

(a) CC runs the ONE operator statement, as the database owner:

```sql
select public.catering_refund_observe_set(true);
```

It prints the new transition count and how many payments it stamped. (The job's tooling folder holds exactly this
statement, the ON form and the OFF form, as `observe-switch.sql`. It is a file to copy from, not a program: a person
runs the statement.)

(b) Then set `CATERING_REFUNDS_OBSERVE=1`.

No Stripe account change is made, before or after.

**Turn-off, in this order:** unset `CATERING_REFUNDS_OBSERVE`, then run
`select public.catering_refund_observe_set(false);`.

**After any turn-on or resume, EVERY payment shows no figure for at least 5 minutes, read or never read.** The first
sweep tick after a turn-on reads nothing; the next one starts reading. Watch the sweep's heartbeat (`cron.success`,
counts only) until `never_read = 0`. The heartbeat also reports `ledger_rows_read` and `oldest_unchecked_at`: read
them, because the sweep's duration was never measured before turn-on.

**If a step is skipped.** If the env switch is turned on WITHOUT the statement: after a recorded OFF the sweep refuses
to work (`observe_not_recorded`); after an unrecorded OFF of 60 minutes or more the next claim re-stamps everything by
itself; an unrecorded OFF and ON inside 60 minutes is, to the database and to Stripe, a few missed cron ticks, and
loses nothing a missed tick does not lose (main's ledger kept recording; the hourly re-read is at most that much
later). Schema missing with a switch ON: every RPC answers `refunds_unavailable` (503) and the sweep writes a
`cron.failure`; nothing falls back to 0357's sender (its grants are gone).

**The sweep.** `/api/cron/catering-refund-sweep`, every 15 minutes, at most 120 seconds a run. GETs only: it cannot
create a refund. It is not in the job watch and sends no alert. A sweep that stops shows as `paused` on every panel
within the hour and on the inventory page, and resumes with every payment waiting again.

### 4. Inventory sign-off (CC + Juan), before any create turn-on

On `/admin/catering/refunds` (Owner / CGS only; it exists only while `CATERING_REFUNDS_OBSERVE=1`). Sign off only when
ALL of these hold:

- observation recorded ON and live;
- paused 0, never read 0, dirty 0, not complete 0, and no read left open;
- on TWO loads at least 15 minutes apart, with the SAME transition count on both (a change that arrives during the scan
  shows as dirty and must clear);
- every disagreement with main's payment status explained in the sign-off note;
- unresolved requests 0 (CC confirms with one count); claims 0;
- the `unsettled_checkouts` line read and understood as NOT covered.

The page shows "last claim" AND "last finished pass" (with its read counts). **A claim newer than the last finished
pass means a sweep that started and did not finish: do not sign off.** Wait for a pass that finishes.

### 5. Turning creates on

Only when ALL of these hold:

- B2 and B3 are merged AND applied. Until then the database refuses every create (`refunds_not_activated`):
  `catering_refund_parts_ready()` answers false, and the build constant `REFUND_PARTS_BUILT` must agree.
- The boundary for notifications is agreed with B2 / B3: no backlog (B2 reads the mirror's `first_seen_at`).
- Juan's checklist above ("Before `CATERING_REFUNDS=1`") is recorded per Stripe account.
- The inventory sign-off (step 4) is recorded.
- Juan's word.

Then set `CATERING_REFUNDS=1`, with `CATERING_REFUNDS_OBSERVE=1` already on. **Never create a production refund as
proof** that it works.

### 6. What staff see, and the unconfirmed refund

**Figures.** A payment shows its figures and the Refund button only when Stripe was read in full recently and nothing
changed since. Otherwise it says it is checking with Stripe and shows no number, with a Check Stripe button (refund
roles, no password). It shows paused when the sweep is not running: tell CC.

**After a press.** Each refund the press made is listed. The figures come back a few minutes later.

**Two copies of one press.** A double tap, or a press that meets a sweep read in flight, is answered:
"This copy of your press did not send a refund. Check the list below before you try again." The payment then shows no
figure for 5 minutes. Look at the list first. If it shows a refund in progress, do not press again.

**Unconfirmed.** If Stripe's answer did not confirm the refund, the request row reads:
"Stripe has not confirmed this refund. Do not refund it again. We keep checking. If it is still not found after
<releasableAt>, a MoO or the owner can resolve it."
Do not refund it again. Its amount stays held. No other refund can be made on that payment until it is resolved. The
sweep and Check Stripe keep looking for it, and bind it by themselves when they find it.

**A definite Stripe refusal is unconfirmed too.** Every answer that is not a success carrying our refund counts as
unconfirmed, even a plain refusal such as "this charge is already refunded" (DR4: a status code does not prove the
request was not executed). Such a request blocks its payment until a MoO or the owner releases it after 24 h with the
finding from Stripe's log (below). That wait is by design.

**How the one request leaves.** The refund request leaves through Node's own HTTPS client on a fresh connection, never
through `fetch`: under the Fetch standard, `fetch` sends a request again on a new connection after an HTTP 421
Misdirected Request answer (verified locally on Node 22; this is the Fetch standard's behaviour, not a Stripe fact). So
one press can never send the same request twice. A 421, a redirect or any other non-success answer is unconfirmed.

**Resolving it (MoO with a membership at the shop, Owner or CGS; a fresh password).**

1. The panel names the Stripe account (this shop's own, or the shared one) and the mode (live or test). Open the
   payment `pi_…` in that account and mode. If it does not open there, you are in the wrong account: stop.
2. Find the request with the key `catering-refund:<request id>` in Stripe's request log (Developers -> Logs). Stripe
   documents filters by date, status, method, endpoint and resource id, not by key, and no retention period
   (UNVERIFIED, section 9 below). If the log cannot be read, or no longer goes back that far, the finding is
   "could not tell".
3. Pick what the log showed:
   - **The request SUCCEEDED:** Attach the refund it created. Pick it from the list the panel shows (same amount; id,
     amount, date, Stripe status). Attach works at any time; there is no 24 h wait. If no refund is listed, do not
     release: press Check Stripe, then tell CC.
   - **NO request, or a request that FAILED with no refund:** Release. Only after 24 h from the send, and only after a
     full read made after that. Name the account and the mode you read; they must be the payment's own.
   - **Could not tell, or the refund the log names is not in the list:** there is no in-app exit, by design. Tell CC,
     who resolves it by a normal reviewed correction. Nothing is released.

Expected cases, not alarms:

- **A refund our own request created in the same second as the arm is never bound automatically.** Stripe's refund
  time is whole seconds, so it can look earlier than our send. A person attaches it (the "succeeded" case above).
- **A request that was armed but whose send never left** (the arm call failed in transport) looks like any unconfirmed
  request. Stripe's log shows no request. Release it after 24 h with the finding "no request".

Only CC can resolve these:

- **The panel says the Stripe key for this shop changed since the refund was sent** (`credential_changed`). Nobody can
  release or attach it in the app: tell CC.
- **An armed request whose payment stopped being eligible** has only the CC exit. Release and Attach refuse it with
  `payment_not_eligible` ("This payment can no longer be refunded here. Tell CC."): only CC resolves it.
- **Rotating a shop's Stripe key strands every open unconfirmed request of that shop.** After the rotation, release,
  attach AND the automatic bind all stop for those requests (`credential_changed`; a read that finds the matching
  refund holds it instead of binding it, and the panel says the key changed: tell CC). Resolve every open unconfirmed
  request BEFORE rotating a key, or tell CC before you rotate.
- A row the old sender attempted before 0359 carries no key record and is refused the same way: tell CC.

A real second refund is a new request, made with a new press, after the first is resolved.

### 7. Turning OFF

Either switch, any time, in any order (for OBSERVE, the turn-off order of step 3). Nothing to drain. Main's webhook
records a refund that exists at Stripe exactly as today. What stays: a reserved or unconfirmed request keeps its
reservation; the sweep finds it when OBSERVE is next on, and the inventory page and the panel list it. A turn-on after
an OFF starts with every payment waiting (step 3).

### 8. Known limits (plan section 9, with CC's rulings)

| Severity | Limit, in plain words |
|---|---|
| P2 | An unconfirmed refund is released, but its request did land at Stripe and was not yet listed. The exit has 24 h, a full read after it, a finding from Stripe's request log in the payment's own account and mode, and a named person. If the refund appears later, it is copied and counted at once and reported as a released request with a refund. |
| P2 | Accepted by CC: a change at Stripe that nothing shows yet (no event reached us), between the fresh read and the send. Stripe refuses anything past the charge; the press carries the amount it showed; one unresolved request per payment. |
| P2 | Accepted by CC: an event arrived, and Stripe's lists and retrieves still do not show the change. See the first required statement below. |
| P3 | An env switch turned off and on inside 60 minutes without the operator statement is not seen by the database. It equals a few missed cron ticks (step 3). |
| P3 | A `refunded` payment whose refund later failed stays `refunded` (main's rule). The panel and the inventory show the disagreement; the fix is a normal reviewed correction. B1 never writes the status. |
| P3 | An unconfirmed request whose log "could not tell", or whose refund is not in the list, has no in-app exit. It stays reserved and visible; CC resolves it. |
| P3 | One payment of an order that cannot be read in full (an unreachable key, an id conflict) blocks in-app refunds on the order's other payments. The inventory shows it with its reason. |
| P3 | Attach has no 24 h wait. It rests on a retrieved refund, a named person and a fresh password. |
| P3 | A Stripe change with no event is shown up to about an hour late inside the 120-day window, and after that only on an event or a press. A create never uses a shown figure: it reads again in the same request. |
| P3 | After any change on a payment, ours included, its figures are withheld for at least 5 minutes. Two copies of one press, or a press that meets a sweep read in flight, answer "check the list" and the payment shows no figure for 5 minutes. |
| P3 | A payment with too many refunds to read in one budget stays without figures. Catering payments carry a handful. |
| P3 | A Stripe refusal holds the payment 24 h (every non-2xx is unconfirmed). One unreachable key leaves that shop's payments without figures. |
| P3 | No alert when the sweep stops. It fails closed (`paused`) and resumes with every payment waiting. |
| P3 | A database with an empty or pruned webhook ledger shows no figure for the payments it cannot cover. Prod's ledger goes back to the first delivery and nothing prunes it today. |
| P3 | The sweep's duration is not measured before turn-on. The heartbeat and the inventory report it from the first run. |

**Required statements.**

- **The accepted residual (CC, Q6).** Stripe does not document that a list or a retrieve already shows a change when its
  webhook arrives, so B1 waits 5 minutes after any sign of change before it shows or uses a figure. **This lag can
  exceed five minutes.** A change that neither an event nor a read shows yet can still be missed, inside the charge's
  own cap.
- **Ledger gaps (CC, T3).** "Gaps" in main's webhook ledger means retention only. A delivery lost INSIDE the ledger is
  not seen from the ledger (accepted residual, P3). Its cover is the re-read: every payment inside the 120-day window
  gets a complete read about every hour (due 45 minutes after its last one, on the 15-minute cron, oldest first, as far
  as the run's time budget reaches). A create never rests on the re-read: it makes its own complete read in the same
  request. Beyond 120 days only an event or a staff press re-reads.
- **A future test-data purge** (the 0193 pattern) must delete B1's rows (`catering_refund_observed`,
  `catering_refund_payment_state`) BEFORE the payment rows. B1's foreign keys are NO ACTION: a payment row B1 holds a
  row for cannot be deleted first. **Lock the parents first** (refund B2 fix round, FX-1): in the purge's ONE
  transaction, BEFORE any delete, take the purged users rows, then quote rows, then payment rows `FOR UPDATE` (each in
  one statement, ascending id); then delete child-first. With 0362 applied, B2's control row comes before all of them
  and B2's rows are deleted first (Part B2, section B2.12).

Also stated: B1 never writes a table or column main reads for its own logic; the named audit appends (section intro)
are aside.

### 9. Stripe citations (plan section 8, fetched 2026-11-28; fragments are verbatim)

| Used for | URL | Quote |
|---|---|---|
| A `succeeded` refund can still fail | docs.stripe.com/refunds ("Handle failed refunds") | "A refund can fail if the customer’s bank or card issuer can’t process it." · "This process can take up to 30 days from the post date." · "When using the API, a Refund object’s status transitions to `failed` and includes these attributes:" · "In the rare instance that a refund fails, Stripe notifies you using the `refund.failed` event" |
| A pending refund can sit 45 days, then fail | docs.stripe.com/refunds (intro) | "If your balance is still insufficient 45 days after you create the refund, the refund fails" |
| `succeeded` -> `requires_action` | docs.stripe.com/refunds ("Refunds that require action") | "Refund is expected to arrive in customer’s bank \| `succeeded`" · "Customer’s bank returns the funds back to Stripe \| `requires_action`" · "the funds are returned to Stripe and the refund transitions back to `requires_action`." |
| Cancel | same page | "Only Dashboard cancellations are currently supported for card refunds." |
| Status values | docs.stripe.com/api/refunds/object | "Status of the refund. This can be `pending`, `requires_action`, `succeeded`, `failed`, or `canceled`." |
| The 120 days | an operating policy, not a quote: 45 days pending + 30 days for a bank return + the customer-side delay ("approximately 5-10 business days later"), with margin. How long after `succeeded` a `requires_action` return can come is NOT stated: **UNVERIFIED**; safe side = any ledger event still marks the payment dirty after 120 days, and a staff press always re-reads. |
| Refunds never exceed the charge | docs.stripe.com/api/refunds/create | "You can do so multiple times, until the entire charge has been refunded." · "This method will raise an error when called on an already-refunded charge," + "or when trying to refund more money than is left on a charge." |
| Our id rides on the refund | docs.stripe.com/error-low-level ("Server errors") | "When creating a resource, include a local identifier in its metadata" + "so you can match an object received through a webhook to your local records, including after reconciliation." |
| A claim is correlation, not proof | docs.stripe.com/api/refunds/update | "Updates the refund that you specify by setting the values of the passed parameters." · "This request only accepts `metadata` as an argument." So metadata can be written after creation: a read binds only the unique candidate that also matches payment, amount, PaymentIntent / charge and time [Q2], and money never depends on a binding. |
| A refund's `created` is whole seconds [DR14] | docs.stripe.com/api/refunds/object | "Time at which the object was created. Measured in seconds since the Unix epoch." |
| One POST, no retry, staff reconcile | docs.stripe.com/error-low-level | "Treat the outcome of a request that returns `500` as indeterminate:" + "the operation might have produced side effects even though you received an error." · "If the outcome is still unknown after that window, don’t retry with either the old key or a new one." · "Restoring connectivity doesn’t tell you whether the original request succeeded." |
| 24 h | docs.stripe.com/error-low-level ("POST requests") · docs.stripe.com/api/idempotent_requests | "Stripe retains keys for at least 24 hours and can remove them after that." · "We generate a new request if a key is reused after the original is pruned." These are about key retention. They do NOT say an empty list after 24 h proves no refund: hence the finding the releaser must state, and section 9's first row. v2 never re-uses a key. |
| Does a 4xx mean "not executed"? | docs.stripe.com/error-low-level | NOT FOUND. The nearest text is about caching ("Errors that occur before execution begins, such as invalid parameters, an invalid API key, or rate limiting," + "don’t cache a result."); a status code does not say which side of "execution begins" an error fell on. **UNVERIFIED** -> every non-2xx is unconfirmed (DR4). |
| The request log a releaser reads [P3-5] | docs.stripe.com/development/dashboard/request-logs · docs.stripe.com/workbench/overview | "The [Logs] tab includes a list of recent API requests and responses for your Stripe account." The documented filters are date, status, method, API endpoint, source, API version, error type / code and resource id. A filter by idempotency key: NOT FOUND. How far back the log goes: NOT FOUND. **UNVERIFIED** -> the release needs a positive statement of what the log showed; "could not tell" releases nothing and goes to CC. |
| Which account a key belongs to [DR15] | docs.stripe.com/api/accounts/retrieve · docs.stripe.com/get-started/account | The documented call is `GET /v1/accounts/{id}` ("Retrieves the details of an account."), which needs the id; a call by which a key learns its OWN account id: NOT FOUND. "You can find your account ID in your Account and Personal details settings." **UNVERIFIED** -> B1 does not call it; the account is named by the credential slot the read resolved, and the person proves they are in it by opening the PaymentIntent there. |
| Discovery | docs.stripe.com/api/refunds/list · /api/pagination · /api/refunds/retrieve | "Only return refunds for the PaymentIntent specified by this ID." · "Only return refunds for the charge specified by this charge ID." · "If `false`, this set comprises the end of the list." · "Retrieves the details of an existing refund." |
| Refund -> payment; the owner charge | docs.stripe.com/api/refunds/object · /api/charges/object · /api/payment_intents/object | "ID of the PaymentIntent that’s refunded." · "ID of the charge that’s refunded." · "ID of the PaymentIntent associated with this charge, if one exists." · "ID of the latest Charge object created by this PaymentIntent." · "Amount in the smallest currency unit captured" |
| The charge's own cumulative | docs.stripe.com/api/charges/object | "Amount in the smallest currency unit refunded" + "(can be less than the amount attribute on the charge if a partial refund was issued)." Whether it includes pending refunds, or drops a refund that later failed: NOT FOUND, **UNVERIFIED**. **It is not used anywhere** [Q3]. |
| Events are triggers only | docs.stripe.com/webhooks | "Stripe doesn’t guarantee the delivery of events in the order that they’re generated." · "You can also use the API to retrieve any missing objects." |
| Which refund events exist | docs.stripe.com/refunds ("Refund events") | "`refund.updated` \| Sent when the refund is updated." · "`refund.failed` \| Sent when a refund has failed." · "`charge.refunded` \| Sent when a charge is refunded, including partial refunds." Which of them this account is subscribed to is not assumed: the sweep covers all of them. |
| **UNVERIFIED, each with the side taken** | | **Read-after-write** (that a list or retrieve already shows a change when its webhook arrives): **accepted in writing by CC [Q6]**; 5 minutes must pass between the dirty instant and a read that counts, for the display, the reserve, the arm, the attach and the release alike. The interval is a policy, not evidence that Stripe has converged [R15]: section 9, rows 2 and 3. **List consistency across pages:** every id retrieved; every already-mirrored id retrieved again; both lists. **Refund ids unique across accounts / payments:** an id under two payments is `evidence_conflict` (not complete, dirty, listed). **Every refund carries `payment_intent`:** the charge list, and the charge match. **A webhook payload's object is never expanded:** docs.stripe.com/api/events/object does not say (NOT FOUND); F2 matches scalar and expanded ids and the object's own id. **That two credentials knowing one PaymentIntent id mean one charge:** every permitted account must answer and all must agree, amounts included. |

Two rows above use names the rulings later changed: [DR14] (whole-second comparison) is WITHDRAWN by [T1]: the
automatic bind compares at full precision, and a refund in the arm's own second goes to a person. [DR15] is replaced
by [T5]: the account is still named by its credential slot and mode, and the arm also records the credential
fingerprint (a non-secret hash, never the key).

## Part B2: customer and staff refund email (0362)

Plan `PLAN-refundB23.md` revision 3 section 2, under CC's build rulings BB0-BB11 and Juan's two answers of 2026-11-29:
**Q1: no automatic customer email when a refund fails or is canceled after the receipt went; staff are told to
contact the customer. Q2: ONE reply-to address for both shops (`CATERING_REFUND_REPLY_TO`, a `refund@` mailbox).**
Part B3 (the digest, 0364) follows 0362. The 0363 sweep hotfix is independent.

### Daily staff refund digest (B3, 0364)

#### Turning on the digest (Juan)

1. Install 0364 after 0359 and the accepted 0362 round 4. Leave the digest switch unset.
2. Turn on B1 observation using step 3 above, including the database observation record and `CATERING_REFUNDS_OBSERVE=1`. On the refund inventory page, confirm that the first complete scan has finished across both shops. Check the last finished pass and the inventory counts in step 4. A sweep claim alone does not establish completion.
3. Historical failures first discovered by that scan take their first-seen date. The daily digest covers *yesterday* in Eastern time. Let the legacy digest cover the final scan day. For example, if the scan finishes on Monday ET, Tuesday's digest still covers Monday. Wednesday's digest can be the first B3 run.
4. After that legacy digest runs, Juan sets `CATERING_REFUND_DIGEST=1` and redeploys the serving environment. The first digest run on that deployment uses B3.

To roll back, Juan unsets `CATERING_REFUND_DIGEST` and redeploys the serving environment. The first digest run on that deployment uses the legacy report. The refund panel and notices have independent switches.

0364 checks function fingerprints. If a later migration re-emits a pinned function body, update its fingerprint in the same change and verify both the digest reader and B1's create readiness gate on sim before rollout. A mismatch can make the digest unavailable and block refund creation even with the digest switch off. Check a scoped read with `catering_refund_digest_facts` and confirm `catering_refund_parts_ready()` returns true without issuing a production refund.

Daily dollars use positive 0333 cumulative deltas by event date in Eastern time. A late event can revise a rerun of its own date or a later delta. A refund observed only by polling can contribute zero dollars here. Stripe's cumulative charge behavior after a failed refund is unverified. Before paying another way, staff should check the refund panel when available. When the panel is off, check with the person who issued the refund in Stripe. For requests reserved but not sent or still awaiting verification, ask someone with access to Stripe what happened to each request.

Observed statuses can miss changes between scans or while notices are off. A failure or cancellation appears on its observed edge day. Another successful refund on the same payment calls for verification before reimbursement. Recent successful app requests with a baseline receipt decision appear on the decision day. Older baseline decisions share one coverage count. Dates for baseline receipts are the occurrence creation time, since those rows carry no observed_at. Open reservations and delivery obligations reflect the database snapshot at the check.

The current quote determines the shop. An occurrence with an empty or mismatched shop contributes one standing attribution count until the shop agrees for recipients authorized for that quote. Empty scope returns zero shops. Only an all-shop recipient includes unassigned quotes. On an integrity, scope or transport failure, the other digest sections continue. Staff see one instruction based on panel availability.

- Panel on — “We couldn't load yesterday's refund figures. Before reimbursing a customer, open that order's refund panel and check whether any refunds failed or were canceled.”
- Panel off — “We couldn't load yesterday's refund figures. Before reimbursing a customer, confirm with the person who issued that order's refunds in Stripe whether any failed or were canceled.”

#### Standing items staff may see again

| Digest item | Why it can persist | Staff action |
|---|---|---|
| Possible duplicate | Another refund is already attached to the request. A duplicate claim can remain on later digests after staff reconcile it. | Check both refunds with the issuer and confirm what the customer received before considering another reimbursement. |
| Voided payment with a checkout reference | The voided payment can retain its checkout session indefinitely. | Treat this as a coverage note. If the customer reports a charge, verify the payment with the issuer before acting. |
| Refund attributed to a different shop after a quote moves | The digest follows the quote's current shop. The historical occurrence keeps its original shop. | Confirm which shop owns follow-up with the other shop so one team handles the order. |

### B2.1 The switches (all must be open for anything to be sent)

| Layer | What | Unset / off |
|---|---|---|
| Env | `CATERING_REFUNDS=1` | the notices cron answers `{ skipped: "refunds_off" }` before any client: main, byte for byte |
| Env | `CATERING_REFUNDS_OBSERVE=1` | the cron runs in MAINTENANCE: only the dated ends (below), nothing decided, read or sent |
| Database | 0362 installed and intact | missing: 503 `notices_unavailable`; drifted: `install_drift`, nothing sent |
| **Operator record (THE AUTHORITY)** | `select public.catering_refund_notices_set(true);` (owner only, CC) | nothing is decided or sent; every send attempt answers `notices_off` |
| House delivery switch | `report_settings.digest_delivery_mode` = `live` (read in the SAME statement that creates each email row, and again before every send) | an email row born while it reads anything else (`off`, `preview`, missing, not a string) is `suppressed` / `email_off` for good |
| Customer allowlist | `CATERING_REFUND_EMAIL_ALLOWLIST` (unset or empty = closed; `*` = everyone; a list = exactly those; every entry is `*` or a plain-ASCII address the database itself would accept, so one malformed entry, a tab, a line break, any other control character, or ANY character outside plain ASCII (an accented letter, a dotted capital I) inside an entry closes the whole list), then `PORTAL_MAGIC_LINK_ALLOWLIST` | the receipt is `suppressed` with the first closed reason |
| Staff switch | `CATERING_REFUND_STAFF_EMAIL=1` | staff notices `suppressed` / `staff_email_off` |
| Reply-to (Juan Q2) | `CATERING_REFUND_REPLY_TO` (ONE address for both shops) | no reply-to header; the receipt is still sent and ends "Questions? Contact <shop>." |

### B2.2 Applying 0362 (CC; sim first, then prod on Juan's word)

1. Pinned tooling (`SCR/refund-0362/`): pre-flight (read-only), dry run, apply, verify, re-apply refusal. The file
   refuses by name if it is already applied, if 0359 or its relied-on bodies are not 0359's (both fingerprints), if a
   dependency column is missing, or if a function of B2's names exists.
2. After the apply: `select public.catering_refund_notices_installed();` = true and
   `select public.catering_refund_b2_ready();` = false (notices are recorded OFF at install). Applying 0362 turns
   nothing on.
3. Stamp the header under the gate line: `-- APPLIED TO PROD <date> (schema_migrations version <v>, name '0362_catering_refund_notices')`.
4. B1's proofs on the 0362 schema: `node scripts/sql-harness-0359.mjs --stage 0362` (offline), and on the sim
   `node scripts/sim/refund-0359-lock-check.mjs --stage 0362 --ref=<sim>` and `node scripts/sim/refund-0362-lock-check.mjs --ref=<sim>`.

### B2.3 The operator statement

`select public.catering_refund_notices_set(true);` records ON (owner only; no app role can run it). It prints the
transition count, `on_since` and the BASELINE counts by kind: everything that already exists at that instant (every
mirrored refund, every request) is recorded as baseline and is **never** emailed. **Running it again prints
`unchanged` and changes nothing** (no new `on_since`, no baseline, no audit row). `set(false)` records OFF. Each real
transition writes one destructive `catering.refund.notices_switch` audit row (actor null, `actor_context operator`).

### B2.4 What notices OFF guarantees (in AA1's words)

**No new send starts once the OFF row commits; a send already started finishes or fails within the run's own time
limit (120 seconds). To stop email, record OFF; unsetting env in one deployment does not stop another.** There is no
cancel and no transport change: a send that was admitted just before OFF can still reach our email service (R-16).

**What still runs while OFF:** the dated ends only (a held receipt at 50 days, a scheduled receipt 72 hours after its
hold, an undecided row at 72 hours, a "may have been sent" row at 23 hours: each ends at its fixed instant, with no
email and no Stripe call). An answer from a send that had started before OFF is still recorded. The "Tell the
customer" staff item of a receipt that ended while OFF is raised at the first pass after ON (while ON, it is raised in
the SAME pass that ended the receipt). When a receipt ends because the customer or their address changed, its staff item
is recorded in the same step that ends it. The first leasing pass that actually picks a recipient's item while ON
starts that recipient's 72-hour clock. An unpicked item waits, even if the first leasing pass comes days after ON.
If the item was picked and notices stay ON throughout, 72 hours without another leasing pass can leave it
`too_late`. With `CATERING_REFUNDS_OBSERVE` unset, maintenance neither leases nor sends. It can end a previously
picked item at 72 hours while an unpicked one still waits. Turning notices OFF and back ON retires an earlier
period's clock. The ordinary eligibility and retry checks still apply.

There is no job-watch email for a stopped notices cron. In Admin → Catering refunds → Notices, check the last pass,
oldest due item and number overdue by an hour. If “Staff notices not sent” increases, open the refund panel's staff
entry, check the refund in Stripe and follow “Tell the customer” manually.

The inventory counts the "may have been sent" rows while OFF, and keeps a running
count, by state and reason, of every row the dated ends settled while OFF or paused ("Settled while refund email was OFF
or paused"). With `CATERING_REFUNDS_OBSERVE` unset the cron runs the same dated ends only.

**OFF and creates:** recording OFF stops NEW refund reservations at once (the create gate reads it), but a
reservation already made can still be armed and sent to Stripe. Its refund is not emailed if Stripe creates it while
notices are OFF (it is baseline at the next ON), and is emailed normally if it is created after notices are back ON.

### B2.5 The guarantee about refunds that fail (BB1, in one sentence)

**B2 notifies on every refund status change it observes, plus every refund that ends failed or canceled; a refund that
was briefly "needs action" or "pending" and came back to "succeeded" between two B2 passes may go unseen, and then
the customer's receipt stays true.** **A non-succeeded status that is back to succeeded before its staff notice is sent
is not mailed (the receipt was true); it is counted on the inventory** ("Staff notices not sent because the refund was
back to succeeded"), from the reason recorded on the notice at the moment it was dropped, so two quick statuses in a row
("needs action", then "processing", then succeeded) count as two. B2 records the status it saw for every refund (in the same sweep pass that mirrored it, newest
first) and compares the next status with that one, never a timestamp. Stripe's documents do not say that a `failed` or
`canceled` refund never changes again (UNVERIFIED, section B2.11): any later sighting of a status other than
`succeeded` after a receipt was decided raises the staff notice anyway. **And the other way:** a refund whose receipt
was withheld, or for which B2 started sending staff a notice about a change to a non-success status, raises a staff notice "Refund now succeeded"
when B2 next sees success. Starting the earlier staff notice records this obligation even if the email service refuses it.
A live scan checks for success even when the last recorded status was already `succeeded`. The same step raises
the staff item and withholds any unattempted customer receipt (`failure_notified`). A receipt can no longer be
scheduled or admitted, including a repeat attempt after the recovery item closes. An earlier accepted receipt
stays in the history.

If a status change made any recipient's recovery item obsolete, a later success raises a replacement. Someone who
already received the first recovery may receive the replacement too. An obsolete duplicate of the same mailbox
alone does not trigger a replacement. A recovery can close even when a recipient had no address, was suppressed,
timed out, was too late, or the send failed or had an unknown result. Check “Staff notices not sent” for follow-up.

### B2.6 What each email says and to whom

| Email | To | When |
|---|---|---|
| Customer receipt (ONE email, English then Spanish) | the payer on the payment, checked against the quote's LIVE revision (same shop, same customer, an active customer row with an address) | the refund is `succeeded`; 30 minutes + 60 s after B2 first saw it succeeded; and a fresh complete Stripe read just before EVERY send attempt |
| Refund not confirmed by Stripe / Refund needs CC | the issuer of the request + the contact | an armed request 15 minutes unbound / its Stripe key changed |
| Refund released / Refund matched | the issuer + the contact | a MoO / owner released or attached it |
| Refund made in Stripe | the contact only | a refund no app request holds (made in the Dashboard, or metadata removed) |
| A refund in Stripe does not match an app request / A released refund appeared | the named request's issuer + the contact (the contact only when it names no request of this payment) | at once (duplicate, never-sent), or 24 h after first sight while still unmatched |
| Refund failed / was canceled / needs action / is processing again | the bound or named request's issuer + the contact, else the contact | failed or canceled at any time; any other non-succeeded status after a receipt was decided |
| Tell the customer about their refund | the same | a receipt that ended without being sent (or may have been sent) for a reason staff must act on |

**Currency:** a customer receipt is only ever sent for a refund in US dollars. A refund in any other currency is not
emailed to the customer (`currency_unsupported`) and staff get "Tell the customer"; staff mail prints such an amount as
the whole number Stripe gives plus the code and "check Stripe" (for example `1500 EUR (check Stripe)`). **One mailbox
once:** a notice reaches one mailbox once, even when an address moves from one recipient to another between their two
decisions (the second is `obsolete` / "the same mailbox already gets this notice").

"The contact" = the lead's assignee when they are authorized at the shop, else the oldest active catering manager with
a membership there. Staff recipients follow 0358's rule exactly (a MoO needs a membership at the shop). Staff mail is
in the recipient's language, from `EMAIL_FROM_TEAM` (else `EMAIL_FROM`), with one link to the quote's page; it never
carries the customer's name or address. Nobody qualifies: one `no_recipient` row and the panel's coverage-gap line.

**A refund that fails after the receipt went (Juan Q1, final): no automatic customer email.** Staff get "Refund failed"
with one true sentence about the receipt: "We sent the customer an email saying this refund was sent." / "We did not
email the customer about this refund." / "We may have sent the customer an email saying this refund was sent; our email
service did not confirm it." Then "Open it in Stripe and contact the customer."

### B2.7 The panel's "Customer email" line and "Tell the customer"

Under each Stripe refund: `Waiting for Stripe` · `Will send after <time>` · `Sending` · `Email sent <time>` (our email
service accepted it, nothing more) · `Not sent: <words>` · `May have been sent: tell the customer yourself` ·
`Before refund emails were on: not emailed`, plus "Tell the customer." when the staff item was raised. The two
tell-customer wordings: "We did not email them: <words>." and "We may have sent them an email, but our email service
did not confirm it. Tell them yourself so they are not left guessing."

### B2.8 Timeouts and dated ends

Six failed evaluations in six distinct passes AND 24 hours: `timeout` (a tell for a receipt). A receipt not sent within
72 hours of its hold: `too late` (a tell). Still pending at Stripe after 50 days: `held too long` (a tell). A send whose
answer was lost: "may have been sent" after 23 hours (Resend keeps an idempotency key 24 hours), never "not sent".
For an address-change staff item, the 72 hours start at its first lease and apply only in that ON period (B2.4).

### B2.9 Activation checklist (Juan; replaces "Turning creates on" step by step once B3 exists)

| # | Who | Step | What Juan checks |
|---|---|---|---|
| 1 | CC (Juan's word) | 0362 to prod, stamped; the B2 PR merged | the inventory's Notices section: installed, OFF, zero rows |
| 2 | CC (Juan's word) | 0364 to prod, stamped; the B3 PR merged (Part B3) | `parts_ready()` still false (notices OFF) |
| 3 | Juan (env; CC sets on his word) | `EMAIL_FROM` (the verified domain); `EMAIL_FROM_TEAM`; **`CATERING_REFUND_REPLY_TO` = the ONE `refund@` address for both shops: CC confirms the exact address with Juan first; no address lives in the repo**; `CATERING_REFUND_EMAIL_ALLOWLIST` (an explicit list first, `*` later); `CATERING_REFUND_STAFF_EMAIL=1`; `PORTAL_MAGIC_LINK_ALLOWLIST`; `digest_delivery_mode = live` | each value's LENGTH (never the value); the inventory says "A reply-to address is set" |
| 4 | Juan (live switch) | `CATERING_REFUNDS=1` | the panel shows; creates answer "not activated yet"; the notices cron answers `notices_not_recorded` |
| 5 | CC (Juan's word) | **First prove the provider key** with one NON-refund send from the same deployment (a staff password-reset or digest test to Juan's own address): a wrong or restricted key would make every first refund notice a definite refusal (`send_failed`, final). Then `select public.catering_refund_notices_set(true);` | the key proof was accepted; the baseline counts look like the mirror's refund count (one statement, however many refunds: it baselines in batches until none is left); running it again prints `unchanged` |
| 6 | Juan | the first two notices passes on the inventory, and the next sweep heartbeat | last finished pass under 30 minutes old; zero "may have been sent"; the sweep heartbeat carries `notices_observed` |
| 7 | anyone | **never create a production refund as proof**, never send a live test receipt | |

**Turning OFF:** `select public.catering_refund_notices_set(false);` (section B2.4). Unsetting `CATERING_REFUNDS` stops
the panel and B2 in that deployment only; record OFF first. Nothing to drain.

### B2.10 Residuals, in plain words

- A refund can fail at Stripe days after the customer was told it was sent (up to 30 days); staff are told, the customer
  gets nothing automatic (Juan Q1).
- A refund created before notices were ON is never emailed.
- "Sent" means our email service accepted it; an answer lost past 23 hours is "may have been sent".
- Staff notices do not say WHY a refund failed (B1 keeps no failure reason).
- A Dashboard refund found late waits 31 minutes more than needed (the hold counts from the success B2 sees).
- B2's pre-send read is one more Stripe read of the payment; it can make a staff "Check Stripe" or a create answer
  "check again".
- A stopped notices cron sends nothing and emails nobody about it (not in the job watch); the inventory shows it.
- A role, membership or customer change committing in the same milliseconds as a send is not seen by that attempt.
- A reservation made just before OFF can still be sent (section B2.4).
- A transient "needs action" / "pending" that went back to "succeeded" between two B2 passes is not noticed (B2.5).
- After OFF, a send already started can still finish (or fail) for up to 120 seconds.
- A customer whose address or payer changes after the receipt was decided gets no receipt; staff are told at once (the
  staff item is recorded in the same step that ends the receipt; if the change appears only at that very instant, the
  receipt waits one pass and is ended, with its staff item, on the next).
- `catering_refund_notices_installed()` checks every B2 function's body except its own (a self-check cannot pin
  itself) and the reserved switch's (the one Juan may flip).
- An OFF / ON blip baselines what exists at the ON instant: a refund first seen before the blip that was still waiting
  for its 24-hour "does not match a request" notice is baselined, not mailed (FX-12; the turn-on baseline itself is
  complete, never capped).
- A non-US-dollar refund is never receipted by email (staff tell the customer).
- A staff notice whose recipient's address was handed to another recipient of the SAME notice before that one was
  decided reaches the mailbox once; the second person is not mailed separately (they share the mailbox).
- The notices pass and the sweep record a status B2 has seen; with `CATERING_REFUNDS` unset in a deployment, a
  "may have been sent" row reaches its 23-hour end only when B2 runs again there (the end instant is fixed; it is
  recorded late, never wrongly).

### B2.11 Stripe, Resend and Vercel behaviour relied on (fetched 2026-11-29 with curl; copies + sha256 in `SCR/refundB2-docs/`)

| Used for | URL | Quote (verbatim) |
|---|---|---|
| The statuses B2 classifies | docs.stripe.com/api/refunds/object (sha256 `2e67733c…`) | "Status of the refund. This can be `pending`, `requires_action`, `succeeded`, `failed`, or `canceled`." |
| A succeeded refund can go back to needing action (why BB1 re-checks after a receipt) | docs.stripe.com/refunds (sha256 `c7ee7785…`) | "Customer’s bank returns the funds back to Stripe \| `requires_action`" |
| A refund can still fail later | same page | "This process can take up to 30 days from the post date." |
| The 30-minute hold | same page | "You can cancel eligible card refunds in the Dashboard within 30 minutes of creation, but not after that window." |
| failed / canceled never change again | — | **UNVERIFIED**: no Stripe document says so. Kept as a re-check: any later sighting of a non-succeeded status after a decided receipt raises the staff notice. |
| Resend's definite refusals (B2-11) | resend.com/docs/api-reference/errors (sha256 `8113070f…`) | the 4xx codes `validation_error`, `invalid_idempotency_key`, `missing_api_key`, `restricted_api_key`, `invalid_parameter`, `missing_required_field`, … are a refusal on the FIRST attempt; `concurrent_idempotent_requests` (409), `rate_limit_exceeded` (429), `application_error` (500), `service_unavailable` (503), no id or a timeout are "uncertain"; "`invalid_idempotent_request`" (409) is a key conflict |
| Resend's key window (the 23-hour cutoff) | resend.com/docs/dashboard/emails/idempotency-keys (`SCR/refundB23-docs/resend-idem.md`) | "Idempotency keys are kept in the system for **24 hours**." |
| The 120-second bound (R-16) | vercel.com/docs/functions/configuring-functions/duration (sha256 `226f42ff…`) | "If a function runs for longer than its set maximum duration, Vercel will terminate it." |

### B2.12 Purging test data or cleaning a fixture (owner, ONE transaction; never app code) [FX-1]

1. `select 1 from public.catering_refund_notice_control where id for update;` (B2's control row FIRST).
2. BEFORE ANY DELETE, the PARENT rows `FOR UPDATE`, each in ONE statement in ascending id: the purged users rows, then
   their quote rows, then their payment rows (and, for a sim script that resets it, B1's observation row last).
3. Disable the two named update guards (`catering_refund_notices_guard_upd`, `catering_refund_notice_occurrences_guard_upd`),
   delete B2's delivery rows, then occurrence rows, by the purged payments' ids, enable the guards, and require
   `catering_refund_notices_installed()` true (else RAISE: nothing is deleted).
4. Then B1's rows (mirror, state, requests) and main's rows (payments, quotes, ..., users) by id, child-first. A purge
   migration also asserts its counts against a literal manifest.

Why the parents first: B1's reads (payment, then state, then mirror) and its reserve (users, then payments) then wait at
their FIRST lock instead of meeting the delete in the middle (a deadlock). Proven on the sim
(`scripts/sim/refund-0362-lock-check.mjs` L18-L20, both orders).

## Law-book text

`AGENTS.md` has no refund section yet. The Part B1 text proposed to CC is in
`co-ops-wt/refundB1-parts/AGENTS-proposed-section.md` (CO CC does not edit instruction files).
