/**
 * THE AUDIT ACTION VOCABULARY — every action name this codebase emits.
 *
 * WHY THIS EXISTS. `AuditInput.action` used to be typed `string`, so any spelling
 * compiled and any new action defaulted silently to `destructive: false`. That is
 * how the product-identity family reached production unregistered (sim P2,
 * 2026-08-21) and how `section_question.update` / `item_question.update` sat
 * unregistered beside their own already-registered `create` and `disable`
 * siblings. Nothing failed. Nothing said anything. The forensic filter just
 * quietly stopped covering a family of edits.
 *
 * The registry could not catch that on its own: it is a list of what IS
 * destructive, with no notion of what EXISTS, so an unregistered action and a
 * deliberately-non-destructive one were indistinguishable. This module supplies
 * the missing half — the closed vocabulary — so every action must be
 * ADJUDICATED into exactly one of three lists and there is no silent third state.
 *
 * ENFORCED BY THE COMPILER, not by a scanner. `action` is typed as the union of
 * this vocabulary, so an unlisted spelling is a BUILD failure at the call site
 * rather than a test failure somewhere else, and a typo'd action name can no
 * longer reach the audit log at all. tests/audit-actions.test.ts pins the set
 * invariants the type system cannot express (disjointness, no duplicates, every
 * registry entry accounted for) — the same shape as tests/readiness.test.ts's
 * KNOWN_REASONS closed-vocabulary check.
 *
 * ADDING AN ACTION: put it in DESTRUCTIVE_ACTIONS (lib/destructive-actions.ts)
 * if a HUMAN act alters shared operational config or the accountability record;
 * otherwise put it in NON_DESTRUCTIVE_ACTIONS below. Either way it must be in
 * one of them, and the criterion lives in the registry's own header.
 */

import { DESTRUCTIVE_ACTIONS } from "@/lib/destructive-actions";
// Receiving store/pending-item creation and resolution are shared catalog writes;
// their receiving.* actions enter AuditAction through DESTRUCTIVE_ACTIONS.
// Catalog swaps likewise enter through destructive sku_swap.start / sku_swap.end.

/**
 * Emitted actions that are deliberately NOT destructive.
 *
 * "Not destructive" never means unimportant — `auth_account_locked` and
 * `toast_sales.pull_failed` matter a great deal. It means the row does not
 * belong in the answer to "who changed the kitchen's configuration or its
 * accountability record", which is the one question the destructive flag exists
 * to filter for.
 */
export const NON_DESTRUCTIVE_ACTIONS = [
  "vendor_mail.forward",
  "catering.inbox.ingest",
  "catering.inbox.draft",
  "catering.inbox.escalate",
  // Phase 1b delivery outcomes: the provider's answer to one attempt, observed by the worker, never a human act.
  "catering.inbox.delivery_sent",
  "catering.inbox.delivery_failed",
  "catering.inbox.delivery_needs_review", // Worker-observed permanent refusal; no human act.
  "catering.inbox.delivery_ambiguous",
  "inbound.retries_exhausted",
  "marketing.manual_entry_record",
  "vault.decrypt_failure", // 0235: the vault failed closed (missing/rotated master key, tampered row); entry id + reason code only.
  "station.system_release", // 0230 SQL: observed closure / Toast departure.
  "assignment.system_release", // 0230 SQL: observed Toast departure.
  "shift.system_end", // 0233 SQL: the closing was finalized; held work released (shop_closed).
  "toast_employee_link.auto_create", // 0233: system exact full-name match from the labor pull.
  // 0234 customer profiles: reads and exports of contact data are findable, never destructive.
  "customer.contact_read", // level 9+ revealed one profile's raw email/phone.
  "customer.contact_lookup", // level 9+ looked a person up by email/phone (delete-on-request intake).
  "customer.export_marketing", // level 9+ downloaded the opted-in email list.
  "customer.export_marketing_segment", // Opted-in subset of an authorized list view.
  "customer.export_meta_audience", // level 9+ downloaded the hashed Meta file (switch on).
  "customer.export_refused", // a marketing/Meta export was refused (switch off / role).
  "customer.merge_dismiss", // a manager said two profiles are NOT the same person.
  "customer.catering_link", // level 9+ linked catering/ezCater orders to profiles (observation).
  "ezcater.location_reassigned", // Provider shop observation, including a manual-location conflict.
  "ezcater.toast_reconciled", // SQL-only provider cross-check observation; non-destructive.
  "catering.toast_reconciled", // 0348 SQL: the house reconciler added automatic Toast links (run-level; ids and counts only).
  "ezcater.order_synced", // Provider observation; metadata contains identities/codes only.
  "vendor.import_staged", // Vendor evidence only; staging does not change the catalog.

  // ── AUTH & SESSION ────────────────────────────────────────────────────
  // Sign-in, lockout, token and step-up events. Security-relevant and
  // forensically vital, but not config mutations — the actor is proving who they
  // are, not changing what the kitchen is.
  // A GM asked for a manager's "confirm your email" link (audit W07 B053). The row records the OUTCOME
  // (sent / suppressed + which switch / throttled / send_failed) — never the token or the address. Asking is not
  // a change to the kitchen's configuration; the confirmation itself is auth_email_verified.
  "user.email_confirm_request",
  "auth_account_locked",
  "auth_email_verified",
  "auth_logout",
  "auth_password_hash_upgraded",
  "auth_password_reset_requested",
  "auth_password_reset_success",
  // Written by POST /api/auth/pin-confirm, which had no caller and was removed (audit W07 B159: an unthrottled PIN
  // oracle). Kept in the vocabulary because the name may exist in historical rows; nothing emits it now.
  "auth_pin_confirm_failure",
  "auth_pin_confirm_success",
  "auth_signin_password_failure",
  "auth_signin_password_success",
  "auth_signin_pin_failure",
  "auth_signin_pin_success",
  "auth_step_up_failure",
  "auth_step_up_success",
  "auth_token_consumed_replay",
  "auth_token_expired",
  "auth_token_invalid",
  "session_token_mismatch",

  // ── CHECKLIST & REPORT SUBMISSION ─────────────────────────────────────
  // The operational record being WRITTEN in the normal course of a shift.
  // The corrections to it (revoke, tag_actual_completer, drop) ARE destructive and
  // live in the registry; the ordinary submissions are the baseline they correct.
  "cash_report.submit",
  "cash_report.supersede",
  "checklist.confirm",
  "checklist_completion.create",
  "checklist_completion.supersede_failure",
  "checklist_instance.create",
  "checklist_submission.create",
  "checklist_template.update",
  "opening.phase1_submit",
  "opening.phase2.item_saved",
  "opening.phase2.submit",
  "opening.snapshot_materialize",
  "pm_report.submit",
  // Scheduling Phase 1 (Task 4 Step 5): a Sync now request, and the PM v2 copy acts. Like
  // pm_report.submit, evaluations are an observation of people, not a change to the kitchen.
  "sevenshifts.sync_requested",
  "pm_report.copy_open",
  "pm_report.copy_grade",
  "pm_report.copy_note",
  "pm_report.copy_position_add",
  "pm_report.copy_window",
  "pm_report.copy_done",
  "pm_report.copy_reopen",
  "pm_report.submit_v2",
  // Scheduling Phase 2 (Task 15; emitters in chunk E): building / rebuilding a draft and an edit are proposals in
  // CO-OPS (7shifts stays the schedule people follow); keeping a suggestion changes nothing; the Wednesday draft and
  // its skips are system observations; a generator invariant failure is a system observation (never committed).
  "schedule.generate",
  "schedule.regenerate",
  "schedule.edit",
  // PR SCH: a GM's per-date earlier-opening decision (open earlier / accept / decline / clear) is an EDITED revision of the
  // proposal with its shifts unchanged — a proposal edit like schedule.edit, never sent anywhere.
  "schedule.opening_set",
  "schedule.budget_kept",
  "schedule.draft_auto",
  "schedule.draft_skipped",
  "schedule.generator_invalid",
  "prep.mid_day.item_saved",
  "prep.snapshot_drift",
  "prep.submit",
  "written_report.submit",
  "written_report.update",

  // ── CATERING ──────────────────────────────────────────────────────────
  // The catering stack's own config + pipeline vocabulary. Several of these
  // (catering.kb.* create/update/deactivate) are shared-registry config edits that
  // look destructive by the same criterion as category.create, and are flagged for
  // a lead ruling rather than swept in unilaterally — see the PR body.
  "catering.company.add_domain",
  "catering.company.attach_contact",
  "catering.company.create",
  "catering.company.edit",
  "catering.company.remove_domain",
  "catering.customer.activate",
  "catering.customer.create",
  "catering.customer.deactivate",
  "catering.customer.edit",
  "catering.draft.create",
  "catering.draft.submit",
  "catering.fulfillment.node_upsert",
  "catering.kb.capacity.blackout_create",
  "catering.kb.capacity.blackout_deactivate",
  "catering.kb.capacity.create",
  "catering.kb.capacity.update",
  "catering.kb.faq.activate",
  "catering.kb.faq.create",
  "catering.kb.faq.deactivate",
  "catering.kb.faq.edit",
  "catering.kb.item_size.create",
  "catering.kb.item_size.deactivate",
  "catering.kb.item_size.update",
  "catering.kb.menu.set_flags",
  "catering.kb.packages.activate",
  "catering.kb.packages.create",
  "catering.kb.packages.deactivate",
  "catering.kb.packages.line_item_add",
  "catering.kb.packages.line_item_remove",
  "catering.kb.packages.line_item_update",
  "catering.kb.packages.slot_option_add",
  "catering.kb.packages.slot_option_classic",
  "catering.kb.packages.slot_option_remove",
  "catering.kb.packages.update",
  "catering.kb.pricing.create",
  "catering.kb.pricing.deactivate",
  "catering.kb.pricing.update",
  "catering.kb.rate.create",
  "catering.kb.rate.deactivate",
  "catering.kb.rate.update",
  "catering.kb.zones.activate",
  "catering.kb.zones.create",
  "catering.kb.zones.deactivate",
  "catering.kb.zones.edit",
  "catering.order.pay_intent",
  // The three Stripe rows are SYSTEM OBSERVATIONS, adjudicated the same way
  // `product.resolution_flip` was: `checkout_created` records that the machine
  // minted a hosted Checkout Session for an intent the customer already asked
  // for (actor_id null — the customer is not a staff actor and no shared config
  // moved), and `provider_paid` / `provider_refunded` are written by the signed
  // webhook with no actor at all. Nobody changed the kitchen; the kitchen's
  // money moved and we recorded it. `catering.payment.mark_paid` above is the
  // STAFF seam-advance and stays exactly where it is — the two are deliberately
  // distinct names so "did a human mark this paid, or did Stripe?" is one query.
  "catering.payment.checkout_created",
  "catering.payment.mark_paid",
  "catering.payment.provider_paid",
  // Also a system observation (audit W02 review r5): Stripe told us a delayed payment
  // (a bank debit) FAILED. No money moved and no person acted; the row records that the
  // attempt ended and whether its Checkout Session was released from the intent.
  "catering.payment.provider_payment_failed",
  "catering.payment.provider_refunded",
  // Catering refund step (0357): STRIPE'S ANSWER to a refund a person asked for (created, refused, unknown, found on a
  // retry, refreshed). The human act itself is `catering.refund.request` (destructive, written in SQL by the reserve).
  // This row records what the payment provider then did, so it is an observation like provider_refunded.
  "catering.refund.stripe_result",
  // Catering refunds Part B2 (0362): the notices worker's record of ONE provider attempt (a customer receipt / a staff
  // refund notice): ids, kind, attempt, outcome and the provider's error code only — never an address. A system act
  // (the cron), never destructive.
  "catering.refund.customer_email",
  "catering.refund.staff_email",
  "catering.pipeline.create",
  "catering.pipeline.edit",
  "catering.pipeline.stage_move",
  "catering.prep_demand.consume",
  "catering.prep_demand.release",
  "catering.prep_demand.reserve",
  "catering.prep_demand.resync_skipped_package",
  "catering.prep_demand.settle_skipped",
  "catering.prep_demand.sync_failed",
  "catering.quote.create",
  "catering.quote.revise",
  "catering.quote.send",
  "catering.quote.status",
  "catering_package.create",

  // ── INVENTORY, RECEIVING & ORDERING ───────────────────────────────────
  // Operational events on the inventory spine — things HAPPENING, not
  // config being re-pointed.
  "credit.resolved",
  "delivery.completed",
  "delivery.match_attested",
  "delivery.match_overridden",
  // MAIN WAS RED ON THIS ONE (2026-08-21). `delivery.receipt_attached` shipped in
  // #284 (receipt attach) while `AuditInput.action` was still `string`; #285 closed
  // the vocabulary and made an unlisted spelling a compile error. Both PRs were
  // green alone and their MERGE was red — `next build` failed at
  // lib/receiving.ts:1180 on origin/main. Adjudicated here beside its own sibling:
  // attaching a receipt photo to a delivery is an operational event on the
  // receiving spine that ADDS evidence, exactly like `receipt_linked` next to it,
  // not a human act re-pointing shared config. Non-destructive, same as every
  // other `delivery.*` row in this block.
  "delivery.receipt_attached",
  "delivery.receipt_linked",
  "delivery.received",
  "item_size.create",
  "measure_unit.create",
  // ── Dynamic Pars (2026-08-22) ─────────────────────────────────────────────
  // par.auto_tune / par.auto_tune_shadow are SYSTEM OBSERVATIONS with actor_id null — the
  // product.resolution_flip precedent further down this block. Not destructive however
  // consequential.
  // TWO NAMES, DELIBERATELY (r2-4): one action name may not mean "computed" in v1 and
  // "applied" in v2 under a closed vocabulary. _shadow is the run-level row the nightly
  // simulation writes; par.auto_tune is the run-level row a GRADUATED location writes.
  // ONE ROW PER (location, night), never per SKU: 282 per-SKU rows a night would be ~21x
  // the entire audit log annually (r3). The per-SKU detail lives in par_auto_moves.
  // Both are emitted from TypeScript (lib/dynamic-pars.ts, reached from
  // app/api/cron/toast-sales-pull), NOT from SQL — so neither takes the
  // RESERVED_ACTIONS/report.update path.
  "par.auto_tune",
  "par.auto_tune_shadow",
  // par.suggestion_dismiss: a human DECLINING. Nothing changes — no par write, no pin, no
  // budget. It exists so the trust ramp has a denominator and the ledger can tell "offered
  // and refused" from "offered and ignored" (r2-2).
  "par.suggestion_dismiss",
  // recipe_version.notice_dismiss (catalog Phase 3b): a GM answers a read-time notice ("keep mine" /
  // "got it"). Nothing in the kitchen changes — no recipe, no version — so it is findable, never destructive.
  "recipe_version.notice_dismiss",
  "par_pass.submitted",
  "po.confirmed",
  // "po.reopened" reverses accountability: registered in DESTRUCTIVE_ACTIONS,
  // included in AUDIT_ACTIONS below, never in this non-destructive list.
  "po.draft_created",
  "po.email_sent",
  // po.email_send_uncertain (W19/B108): the provider's answer to a vendor order email was unclear (it may have gone
  // out). A system observation recorded for the trail; the PO is back to confirmed and marked unconfirmed.
  "po.email_send_uncertain",
  "po.placed",
  "po.received",
  "po.reconciled",
  "product.resolution_flip",
  "production.recorded",
  "production.revoked",
  "receipt.parsed",
  "receipt.po_linked",
  "recipe.input_unit_normalize",
  // Batch vs bottle Phase B (0218): a Retrain note on a yield-drift nudge. It records that the
  // drift is a training question and snoozes that nudge; it changes NO recipe, par or stock, so
  // it is not an answer to "who changed the kitchen?" (the card edit is recipe_output.update).
  "yield.retrain_noted",
  // Juan 2026-10-07: the GM may assign the retraining to a KH+ (written beside retrain_noted when
  // the note names an assignee other than the GM), and the assignee or a GM marks it done. Both
  // are task bookkeeping on the note; neither changes a recipe, par or stock.
  "yield.retrain_assigned",
  "yield.retrain_done",
  // Barcode taught at the receiving door (V3-B, 2026-09-16). Teaching a code is a
  // RECOGNITION aid, not a configuration change: nothing about what the kitchen buys, from
  // whom, at what price or in what pack moves — the next scan of that label simply opens the
  // line the receiver would otherwise have hunted for. The row still carries the full
  // provenance (code, sku, level, symbology, vendor, location, invoice, check digit) so a
  // mistaught code is reconstructible. Its sibling `sku.barcode.forgotten` DOES remove a live
  // code from lookups and is registered in DESTRUCTIVE_ACTIONS.
  "sku.barcode.taught",
  // Catalog Phase 2b (0261): a door report ("This case looks different") and its closing are
  // REQUESTS — the pack change itself is audited as sku.pack_version_save (destructive) when the
  // GM applies it; a dismiss ("nothing changed") moves nothing about the kitchen.
  "sku.pack_change_request.file",
  "sku.pack_change_request.resolve",
  "sku.deduplicate",
  "sku_count.recorded",
  // Vendor order guides (V3-A, 2026-09-16). The guide is the READING ORDER of a vendor's
  // laminate, not the vendor's terms — re-ordering it changes which line a manager's eye
  // lands on next, never what the kitchen buys, from whom, or at what price. That keeps it
  // out of the "who changed the kitchen's configuration" filter that `vendor.ordering_change`
  // and `vendor.cutoff_change` answer, and the row still carries the FULL before/after model
  // so the edit is reconstructible. `seeded` is seed 37's one-shot provenance row.
  "vendor.order_guide.edited",
  "vendor.order_guide.seeded",
  "vendor_item.price_recorded",

  // ── TOAST / POS ───────────────────────────────────────────────────────
  // Integration bookkeeping: pulls, mappings, exclusions.
  "toast_depletion.materialize",
  "toast_map.auto_match",
  "toast_map.confirm",
  "toast_map.manual_map",
  "toast_map.reject",
  "toast_map.set_location_guid",
  "toast_map.stale",
  "toast_map.unmap",
  "toast_sales.exclusion_add",
  "toast_sales.exclusion_remove",
  "toast_sales.pull",
  "toast_sales.pull_failed",

  // ── PORTAL & CUSTOMER ─────────────────────────────────────────────────
  // Customer-facing funnel events.
  "lto.event.cancel",
  "lto.event.create",
  "portal.magic_link_consumed",
  "portal.magic_link_insert_failed",
  "portal.magic_link_supersede_failed",
  "portal.magic_link_requested",
  "portal.magic_link_throttled",
  "sms.received",

  // ── SEED & INFRA ──────────────────────────────────────────────────────
  // Scripts, cron and one-shot provenance.
  "audit.metadata_correction",
  "cron.deferred",
  "cron.failure",
  "cron.success",
  // SQL-only (0343, item 4 PR 2): a source DEFINITION is registered (unverified; grants nothing), and a GM+
  // records a new manual demand event. Both rows are written by the definer function itself.
  "demand_source.register",
  "demand_event.record",
  // SQL-only (0352, item 4 PR 7): a GM+ asks for AI insights; the row says who, which shop, which model and how
  // much was set aside, never what was sent. Written by demand_ai_reserve itself.
  "demand_ai.request",
  "ezcater.set_location_uuid",
  "maintenance.note",
  "photo.upload",
  // 0220 digests: one system row per digest run that did work (counts sent / skipped / failed
  // by kind). A system observation with no actor; the per-send record is report_digest_sends.
  "digest.run",
  // Exports PR (Reports hub v2 piece 3): a human CSV/PDF download of a report family, through
  // the same loaders and scope gates as the screen. Reading changes nothing in the kitchen, so it
  // is findable, not destructive. One row per download (family, format, rows, range, shop).
  "report.export",
  // The scheduled package send (Pete at close; the accountant once his email exists). A system
  // send with no actor; the per-send record is report_digest_sends (kind package_*).
  "report_package.send",] as const;

/**
 * Registered as destructive but with NO emitter in the codebase today.
 *
 * Kept deliberately, and NOT deleted: each is either (a) a Foundation-Spec
 * placeholder for capability that is planned but unbuilt, or (b) emitted from
 * SQL rather than from JS, where `isDestructive()` is bypassed and the migration
 * sets `destructive` literally. The closed-vocabulary test uses this list to
 * distinguish "not built yet" from "registered a name nothing will ever write",
 * which would otherwise look identical.
 */
export const RESERVED_ACTIONS = [
  "ezcater.review.dismiss", // SQL-only, append-only Toast review decision.
  "ezcater.item_map.approve", // SQL-only, atomic mapping decision.
  "ezcater.item_map.ignore",
  "ezcater.customization_map.approve", // SQL-only, atomic customization decision.
  "ezcater.customization_map.ignore",
  // Emitted from SQL only (submit_am_prep_atomic and friends set destructive=true
  // directly on the INSERT) — real, live, and invisible to a JS-side scan.
  "report.update",
  // Emitted from SQL only — migration 0193's purge block INSERTs the audit row itself
  // and sets destructive=true literally. There is no TypeScript call site and there may
  // never be one: no app code path deletes catering rows.
  "catering.test_data_purge",
  // Emitted from SQL only: toast_snapshot_dedup_apply (0351) INSERTs one audit row per batch of
  // exact duplicate Toast snapshot payloads it deletes, destructive=true literally. Postgres-only
  // function (no EXECUTE for service_role), so there is no TypeScript call site.
  "toast.snapshot_dedup",
  // SQL-only: save_labor_burden (0338; its contract re-emitted by 0346 with "follow the company") INSERTs its own
  // audit row (destructive literally true, before/after values) in the same transaction as the burden row. No
  // TypeScript audit() call site: lib/facts/labor-burden.ts only calls the RPC.
  "labor_burden.save",
  // SQL-only: 0340 save_labor_payroll_shop INSERTs its own audit row (destructive literally true; before /
  // after the payroll shop in force at valid_from; has_note only) in the same transaction as the row.
  "labor_payroll_shop.save",
  // SQL-only: 0349 save_business_report_gm_visibility INSERTs its own audit row (destructive literally true; the
  // settings in force before, the new ones, which switches went on / off) in the same transaction as the row.
  "business_report_visibility.save",
  // SQL-only: 0343 demand_source_mark and demand_event_save INSERT their own audit rows (destructive literally
  // true) in the same transaction as the status event / the correction. The note never enters the row.
  "demand_source.mark",
  "demand_event.correct",
  // SQL-only: migration 0330 (audit W23 B129, owner decision W23-4 b) switches off empty duplicate
  // catering companies and INSERTs one audit row per company itself. No TypeScript call site.
  "catering.company.deactivate_duplicate",
  // SQL-only: migration 0356 (catering delivery D1). Each delivery writer (record_manual_delivery_job,
  // record_delivery_event, record_delivery_cost, keep_delivery_pickup, record_delivery_gratuity_split,
  // set_delivery_settings) INSERTs its own audit row (destructive literally true; ids, vocabulary and figures, never a
  // note) in the same transaction as the write. No TypeScript audit() call site: lib/delivery only calls the RPCs.
  "delivery.record",
  "delivery.status",
  "delivery.cost",
  "delivery.cost_correct",
  "delivery.pickup_kept",
  "delivery.gratuity_split",
  "delivery.settings_update",
  // SQL-only: 0357 catering_refund_reserve INSERTs one audit row per refund request it reserves (destructive literally
  // true; who, the quote, the payment, the amount, the reason code, where it was opened from — never the note) in the
  // same transaction as the row. No TypeScript audit() call site: lib/catering/refunds.ts only calls the RPC.
  "catering.refund.request",
  // SQL-only: 0359 (Part B1 v2) `catering_refund_release` (F12) / `catering_refund_attach` (F16) each INSERT one audit
  // row (destructive literally true; who, the request, the payment, the finding / the refund id, the account slot, the
  // mode and the credential fingerprint — never the note, never a key) in the same transaction as the row they resolve.
  // No TypeScript audit() call site: lib/catering/refunds.ts only calls the RPCs.
  "catering.refund.release",
  "catering.refund.attach",
  // SQL-only: 0362 (Part B2) `catering_refund_notices_set` — THE operator statement (owner only, run by CC on Juan's
  // word) INSERTs one row per recorded ON / OFF (destructive literally true, actor null, actor_context operator, the
  // transition count and the baseline counts). No TypeScript audit() call site.
  "catering.refund.notices_switch",
  // Emitted from SQL only — migration 0198 rewrote the PostgREST-role grants on public.users
  // (LRA-001 credential columns readable, LRA-214 self-promotion via PATCH) and INSERTs its own
  // audit row with destructive=true literally. Grant changes never go through app code.
  "security.grants_change",
  // SQL-only: migration 0307 (audit W07 B053) marks already-promoted managers' emails verified and INSERTs its own
  // audit row (destructive literally true, actor_context migration_apply). No TypeScript call site.
  "user.email_vouch_backfill",
  // SQL-only: 0201 atomically imports one reviewed Angel price/pack/weight bundle.
  "sku.angel_import",
  // Convention documented in AGENTS.md, written by hand during incident recovery
  // rather than by any code path.
  "audit.gap_recovery",
  // Emitted from SQL only — migration 0196 restores the 342 Phase 1 completion rows that 0176's
  // collapse superseded under their live Phase 2 siblings, and writes this row itself with
  // destructive=true. No TypeScript call site: no app code path un-supersedes a completion.
  "checklist_completion.restore",
  // Emitted from SQL only — migration 0309 (W09/B164, owner decision W09-4 a) supersedes the older of any
  // duplicate live v1 evaluations, keeping the newest, and writes this row itself (ids only) with
  // destructive=true. No TypeScript call site.
  "pm_report.eval_duplicate_collapse",
  // Location lifecycle — the admin surface for it does not exist yet.
  "location.create",
  "location.activate",
  "location.deactivate",
  "location.change_type",
  // Item composition — superseded in practice by the recipe graph's
  // recipe_input.* edges, which ARE emitted.
  "item_component.add",
  "item_component.remove",
  // Planned/unbuilt capability.
  "pars.update",
  "system.config_update",
  "audit.retention_change",
  "reports.bulk_export",
  "reports.bulk_correct",
  // v2 placeholders — scoped permission grants are not in foundation.
  "permissions.grant",
  "permissions.revoke",
] as const;

/**
 * The whole vocabulary. `AuditInput.action` is typed off this, so this union is
 * the set of names that can reach the audit log.
 */
export const AUDIT_ACTIONS = [...DESTRUCTIVE_ACTIONS, ...NON_DESTRUCTIVE_ACTIONS] as const;

export type NonDestructiveAction = (typeof NON_DESTRUCTIVE_ACTIONS)[number];
export type ReservedAction = (typeof RESERVED_ACTIONS)[number];
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Runtime membership check, for the SQL-side and script-side emitters TS cannot see. */
export function isKnownAuditAction(action: string): action is AuditAction {
  return (AUDIT_ACTIONS as readonly string[]).includes(action);
}
