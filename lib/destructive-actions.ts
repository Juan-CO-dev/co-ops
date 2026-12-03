/**
 * Destructive action registry — Foundation Spec v1.2 Section 7.3.
 *
 * Modules cannot mark their own actions as destructive — additions go through
 * this list and a coordinated review.
 *
 * ── WHAT MEMBERSHIP ACTUALLY DOES (corrected 2026-08-21) ────────────────────
 *
 * This header used to say these actions "require step-up auth (password
 * re-entry) for level 5+ users before they can be executed." That is NOT what
 * the registry does, and the stale claim is load-bearing enough to have already
 * caused one wrong decision (see below).
 *
 * `isDestructive` has exactly ONE consumer in the entire codebase:
 * lib/audit.ts's `destructive:` column on the audit row. Step-up is enforced
 * somewhere else entirely — lib/admin/step-up.ts, gated by ROUTE/PATH via
 * `isAdminPath`, with no reference to this list. So adding a name here changes
 * one thing and nothing else: whether the forensic filter can find the row.
 *
 * That distinction resolved a genuine contradiction between two in-repo
 * documents. docs/superpowers/plans/2026-08-20-product-identity.md ruled "None
 * are destructive — do not add them to DESTRUCTIVE_ACTIONS" for the product.*
 * family, while docs/sim/2026-08-21-product-identity-simday.md filed their
 * absence as a gap ("forensic-filter gap only — step-up is enforced at the
 * routes"). Both are right about their own subject: the plan was protecting a
 * step-up behaviour this list does not control, and the sim was describing the
 * forensic filter it does. The sim's reading is the operative one, so the family
 * is registered below — with zero behavioural change to who can do what.
 *
 * THE CRITERION, as the entries below have applied it consistently: an action is
 * destructive when a HUMAN act alters shared operational config or the
 * accountability record — the things you would want to filter the audit log down
 * to when asking "who changed the kitchen?". A system OBSERVATION is not
 * destructive no matter how consequential (see product.resolution_flip in
 * lib/audit-actions.ts's non-destructive list).
 */

export const DESTRUCTIVE_ACTIONS = [
  "vendor_mail.handle",
  "vendor_mail.assign",
  "catering.inbox.handle",
  "catering.inbox.reassign",
  "catering.inbox.send", // Phase 1b: a human Send claims delivery or changes the accountability record to needs_review.
  "catering.inbox.delivery_mode_change", // Phase 1b: owner / CGS flipped off | shadow | live.
  "vendor_location_account.save",
  "vendor_location_account.deactivate",
  "inbound.redrive",
  "receipt.location_moved",
  "delivery.receipt_unlinked", // W20: a manager removed a receipt from a delivery (the match verdict is cleared with it).
  "inbound_alias.save",
  "inbound_alias.deactivate",
  "marketing.milestone_record",
  "marketing.milestone_correct",
  "marketing.manual_entry_correct",
  "marketing.manual_entry_void", // W26-2 b: a person removes a recorded spend entry (append-only voided correction, 0333).
  "marketing.baseline_snapshot",
  "labor_burden.save", // 0338 (SQL-only): a person sets the payroll burden %, which re-prices labor history at read time.
  "demand_source.mark", // 0343 (SQL-only): a MoO+ marks a demand-signal source verified or revoked (opens or closes what may be ingested and used).
  "demand_event.correct", // 0343 (SQL-only): a GM+ corrects or retracts a manually entered demand event (the earlier row stays).
  "business_report_visibility.save", // 0349 (SQL-only): a MoO+ changes what GMs may see in the business report (who sees the labor money).
  "labor_payroll_shop.save", // 0340 (SQL-only): a person sets which shop's payroll a salary belongs to (re-allocates labor history on rebuild).
  "landing_ad_code.create",
  "landing_ad_code.retire",
  "ezcater.review.dismiss",
  "ezcater.item_map.approve",
  "ezcater.item_map.ignore",
  "ezcater.customization_map.approve",
  "ezcater.customization_map.ignore",
  "catering.pipeline.transfer_location", // Human reassignment of a catering order and its demand.
  // W23/B126: a person reopens a LOST ezCater lead after ezCater un-cancelled the order (lost →
  // confirmed/inquiry, re-reserving prep on confirmed). It rewrites the accountability record of an
  // order the board had closed, the same class as a transfer.
  "catering.pipeline.reopen",
  // Item 21 PR 3 — SQL-only (migration 0347, decide_catering_toast): a person links a house catering order to a Toast
  // check, unlinks it, says a check is not a match, or says no Toast ring is expected (and undoes that). Each decides
  // which Toast money is the record of that order, so each is a human act on the accountability record.
  "catering.toast_link",
  "catering.toast_unlink",
  "catering.toast_not_a_match",
  "catering.toast_no_ring_expected",
  "catering.toast_ring_expected",
  // Item 21 PR 5 (0350, written in SQL in the save's own transaction): a person changed a shop's catering ↔ Toast
  // switches (the list, ring codes, automatic linking, its start date, the amount tolerance).
  "catering.toast_settings_update",
  // Item 21 PR 5: a person ran the house reconciler over an OLDER stretch of orders (the cron only looks at the last
  // nine days) and it added links. The links' own record is catering.toast_reconciled; this names who started it.
  "catering.toast_backfill",
  // Catering delivery D1 — SQL-only (migration 0356; each writer inserts its row in its own transaction, destructive
  // literally true). A person records or changes the delivery record of an order: a booking made outside CO-OPS, a
  // status, what the courier cost (and a correction of it), "the old shop still sends it" after a transfer, the
  // recorded driver / crew split of the gratuity (RECORDED ONLY; pays nothing), and a shop's delivery settings.
  "delivery.record",
  "delivery.status",
  "delivery.cost",
  "delivery.cost_correct",
  "delivery.pickup_kept",
  "delivery.gratuity_split",
  "delivery.settings_update",
  // Catering refund step — SQL-only (migration 0357 catering_refund_reserve; destructive literally true): a person asked
  // CO-OPS to give a customer's money back through Stripe (who, the order, the payment, the amount, the reason).
  "catering.refund.request",
  // Catering refund exits — SQL-only (migration 0359 F12 / F16; destructive literally true): a person (MoO, owner, CGS)
  // RESOLVED an unconfirmed refund request: released it as never sent (with a stated finding, the account and the
  // mode they read), or attached a Stripe refund they retrieved to it. Either decides whether money is still owed.
  "catering.refund.release",
  "catering.refund.attach",
  // Catering refunds Part B2 — SQL-only (migration 0362 catering_refund_notices_set; destructive literally true): the
  // operator RECORDED customer and staff refund email ON or OFF (the database row is the authority every send obeys).
  "catering.refund.notices_switch",
  // W23/B129, owner decision W23-4 b — SQL-only (migration 0330): an EMPTY duplicate catering company
  // (no domain, no contact, a same-name company created after it) is switched off (active = false,
  // reversible). One row per company, destructive literally true, actor_context migration_apply.
  "catering.company.deactivate_duplicate",
  // Owner request (Juan 2026-11-15): resend an EXPIRED quote with a new expiry. Adjudicated
  // DESTRUCTIVE, unlike its sibling `catering.quote.send` (non-destructive: a first offer
  // creates a deadline, it does not replace one): a person REWRITES IN PLACE the deadline of
  // an offer that had lapsed, which re-opens payment at the old price on the same quote id —
  // no new revision records the change, so this row is the only record that the offer the
  // customer is paying on today is not the one that expired. "Who re-opened this quote?" has
  // to be one filter. (Membership feeds the `destructive` column only; the route's Tier B
  // step-up is its own decision — see the header.)
  "catering.quote.resend",
  "task.override", // A human acts on another assignee's accountability record.
  "station.create",
  "station.update",
  "station.staffing_update",
  "station.position_create",
  "station.position_update",
  "station.sync",
  "station.event",
  "station.break", // A human changes the shift's availability record.
  "station.timing_update", // Advisory station / position configuration.
  "station.mid_day_trigger", // Nav PR 6 (0353): which station's close starts mid-day prep (shared config).
  "station.not_phase_station", // Nav PR 6 (0353): a station whose close does not move the day (shared config).
  "assignment.create",
  "assignment.retract",
  "shift.end", // 0233: a human ends a shift — releases the station and unassigns open tasks.
  // Mid-shift Pulse v2 (0240): a GM arranges the shop floor (shared config); handoff notes are the
  // shift's accountability record (authored, superseded, acknowledged by a human).
  "station.layout_update",
  "handoff.note_create",
  "handoff.note_supersede",
  "handoff.note_ack",
  "toast_employee_link.create", // 0233: a human links a Toast employee to a CO-OPS user (attribution).
  "toast_employee_link.deactivate", // 0233: a human unlinks one (attribution is cleared).
  // Scheduling Phase 1 (plan 2026-10-15, Task 4 Step 5; registered ahead of their emitters).
  // 7shifts links decide attribution (0269); people settings, skill adjustments, ratings and the
  // tunables change how people are read; PM criteria are each shop's grading config.
  "sevenshifts_location_link.create",
  "sevenshifts_location_link.deactivate",
  "sevenshifts_user_link.create",
  "sevenshifts_user_link.deactivate",
  "people.skill_adjust",
  "people.skill_rating",
  "people.shop_settings_update",
  "people.skill_tunables_update",
  "pm_criteria.create",
  "pm_criteria.update",
  // Scheduling Phase 2 (plan 2026-10-16, Task 15; registered ahead of their emitters in chunk E). A human
  // changing a shop's schedule configuration, a person's scheduling settings, a budget, a pin or a day type,
  // approving a week, or confirming a rebuild that replaces manager edits — each changes the record.
  "schedule.structure_update",
  "schedule.shop_settings_update",
  "schedule.person_settings_update",
  "schedule.budget_set",
  "schedule.regenerate_overwrite",
  "schedule.week_approve",
  "schedule.pin_set",
  "schedule.day_type_set",
  "customer.consent_import", // 0234: a human imports the Toast marketing list (consent events appended).
  "customer.consent_import_cancel", // 0234 r1: a human cancels a half-applied import (its pending events never count).
  "customer.merge_confirm", // 0234: a manager merges two profiles into one person.
  "customer.probable_link_revoke", // A human retires an advisory identity association.
  "customer.erase", // 0234: delete-on-request (identifiers deleted, hashes suppressed, opted out).
  "customer.retention_sweep", // 0234: a human runs the retention sweep (inactive profiles erased).
  "receiving.store_create",
  "receiving.store_sku_create",
  "receiving.pending_create",
  "receiving.pending_resolve",
  "vendor.import_applied", // A human-approved import changes shared vendor catalog configuration.
  // Purchase-order accountability
  "po.reopened",

  // User lifecycle
  "user.create",
  "user.activate",
  "user.deactivate",
  "user.dormant",
  "user.wake",
  "user.promote",
  "user.demote",
  "user.change_locations",
  "user.reset_pin",
  "user.reset_password",
  "user.set_pin",
  "user.change_email",
  // An admin's name / phone edit (W27 / B229): a human change to the accountability record — the phone is the key
  // the rehire check matches a separated person on. Field NAMES only in metadata, never values.
  "user.update_profile",
  // Staff separations (0279): on leave, back from leave, separated, rehired, a correction of the record in force.
  "user.leave_start",
  "user.leave_end",
  "user.separate",
  "user.rehire",
  "user.employment_correct",

  // Location lifecycle
  "location.create",
  "location.activate",
  "location.deactivate",
  "location.change_type",

  // Configuration
  "pars.update",
  "system.config_update",

  // Role-model renumber (Phase 3 — C.41 collision fix, migration 0058).
  // One-shot 0-10 scale renumber of current_user_role_level() + the
  // users.role CHECK + every role-level RLS threshold. Destructive because it
  // alters the authorization semantics of every gated table at once; the
  // migration-emitted audit row sets destructive=true directly (SQL-side, not
  // via isDestructive()).
  "role_model.renumber",

  // Vendor lifecycle
  "vendor.create",
  // Seed 38 (CC 2026-09-20): catalog-repair writes follow sku.angel_import — a human-driven change to shared config, destructive.
  "vendor.merge",
  "sku.item_number_set",
  "sku.price_basis_set",
  "sku.pack_level_supersede",
  "sku.price_supersede",
  "sku.vendor_repoint",
  "vendor.activate",
  "vendor.deactivate",
  "vendor.full_profile_edit",
  // Vendor sub-resource changes (Vendor Directory v2, Slice A).
  // — vendor.contact_change covers add/update/remove of a vendor_contacts row
  //   (op carried in metadata.op = add|update|remove); vendor.ordering_change
  //   covers the same for vendor_ordering_details. Auto-derive destructive=true
  //   via isDestructive(). Append-only (remove = active=false; last-row removal
  //   blocked at the lib).
  "vendor.contact_change",
  "vendor.ordering_change",
  // — vendor.cutoff_change covers add/deactivate of a vendor_cutoffs row (VO-7;
  //   migration 0174). op carried in metadata.op = add|deactivate. Parallels
  //   vendor.contact_change; add = AGM+, deactivate = GM+ (contact floors).
  //   Append-only (deactivate = active=false). Auto-derive destructive=true.
  "vendor.cutoff_change",

  // SKU catalog lifecycle (Item/Inventory Spine — vendor mini-arc, Slice C1).
  // — vendor_items are the purchasable units. create/update/deactivate/activate
  //   on the catalog (GM+); vendor_id is nullable (manual/vendor-less SKUs) and
  //   update may reassign it (incl. → null). Append-only (deactivate = active=false).
  //   Auto-derive destructive=true via isDestructive().
  "vendor_item.create",
  "vendor_item.update",
  // Human changes to recipe lines and ordering membership; tier gates remain route-owned.
  "sku_swap.start",
  "sku_swap.end",
  "vendor_item.activate",
  "vendor_item.deactivate",
  "item_component.add",
  "item_component.remove",

  // Recipe stage (Derivation Spine sub-project 1). Two-tier recipe entity
  // (production→items / consumer→menu_items) + polymorphic input/output edges +
  // menu_items leaf. Config mutations analogous to item_component.* / vendor_item.* —
  // auto-derive destructive=true via isDestructive() so the audit record is
  // consistently flagged. Writes are service-role + app-gated in lib/recipes.ts
  // (GM+ create/edit; MoO+ for menu_price). Append-only for recipes/menu_items
  // (deactivate via active=false); recipe_input/output are hard-deleted edges with
  // before-state in the audit row (mirrors item_component.remove).
  "recipe.create",
  "recipe.update",
  "recipe.deactivate",
  "recipe_input.add",
  "recipe_input.remove",
  // Catalog Phase 1 (2026-10-15): a human edits a recipe line in place (qty, unit, or the
  // ingredient itself) — the same act as remove + add, so it answers "who changed the
  // kitchen?" like its siblings. Seeds 22/25/32 wrote it earlier as non-destructive; those
  // rows keep the flag they were written with (audit rows are never updated).
  "recipe_input.update",
  "recipe_output.add",
  "recipe_output.remove",
  // Batch vs bottle Phase B (0218): a GM rewrites a batch recipe card's yield from the drift
  // nudge (update_recipe_output_yield). The card is shared operational config — every shop's
  // depletion and every future nudge read it — so the edit is destructive. Registered BEFORE
  // its first caller so every commit compiles on its own.
  "recipe_output.update",
  // ── Shop versions of recipes (catalog Phase 3, 0262) ──────────────────────
  // — recipe_version.save: a human saves a recipe's LINE SET for a shop or the global default (an
  //   edit or a Restore; which one rides in metadata). The same "who changed the kitchen?" act as
  //   recipe_input.update, scoped.
  "recipe_version.save",
  // — recipe_version.retire: a shop goes back to the default recipe.
  "recipe_version.retire",
  // — recipe_version.adopt: a shop copies another shop's version as-is (3b's first caller; registered
  //   here so the writer that names it compiles on its own).
  "recipe_version.adopt",
  // — recipe_version.promote: MoO+ makes a shop's version the global default (3b's first caller).
  "recipe_version.promote",
  // Batch vs bottle (0215). Tossing the counted bulk backup is a HUMAN act on the
  // accountability record — waste that variance reads — and its retraction on revoke is
  // the same act undone; both belong under "who changed the kitchen?" (Astra r1 Q11,
  // CC-ruled). Registered BEFORE their first caller so every commit compiles on its own.
  "backup.tossed",
  "backup.toss_retracted",
  "menu_item.create",
  "menu_item.update",
  // ── Menu items per shop (catalog Phase 3, 0263) ───────────────────────────
  // — menu_item.shop_setting_save: a shop's price / sold here / name here saved (or restored).
  "menu_item.shop_setting_save",
  // — menu_item.shop_setting_retire: a shop goes back to the global menu item.
  "menu_item.shop_setting_retire",
  // — menu_item.shop_setting_promote: MoO+ makes a shop's price / name the global one (3b's first caller).
  "menu_item.shop_setting_promote",

  // Category registry (Vendor Directory v2, Slice A).
  // — category.create adds a category to the shared `categories` registry (MoO+,
  //   global). Same "enumerate categorical free-text via registries" principle
  //   as unit.create. Auto-derive destructive=true via isDestructive().
  "category.create",
  // — order_type.create adds an order type to the shared `order_types` registry
  //   (MoO+, global). Mirrors category.create — the traditional supply view
  //   (Produce / Dry Goods / Paper / …). Auto-derive destructive=true.
  "order_type.create",

  // Checklist template lifecycle
  "checklist_template.create",
  "checklist_template.delete_or_deactivate",
  "checklist_template_item.delete",
  // In-place config edit of a prep template item (C.44 Module 3 slice 1).
  // — destructive because it alters operational config (par targets, who can
  // complete a step). Auto-derives destructive=true on the audit row via
  // isDestructive(). Edits are id-preserving; history stays frozen via C.44
  // snapshots. before_state/after_state carry the changed fields.
  "checklist_template_item.update",
  // In-place create of a prep template item (C.44 Module 3 slice 2).
  // — destructive because it alters operational config. Auto-derives
  // destructive=true via isDestructive(). Append-only INSERT (new active row).
  "checklist_template_item.create",

  // Item / inventory registry (Item/Inventory Spine, sub-project 1).
  // — item lifecycle on the new registry. Auto-derive destructive via isDestructive().
  "item.create",
  "item.update",
  "item.backfill",

  // Par layer (Item/Inventory Spine, sub-project 2B).
  // — item_par.update alters operational par config; item.promote_to_global flips
  //   a location item to global (all-locations blast radius). Auto-derive
  //   destructive=true via isDestructive(); append-only / reversible config writes.
  "item_par.update",
  "item.promote_to_global",
  // — item.set_default toggles default-template membership (MoO+); turning it on
  //   propagates enabled lines to every location. Auto-derive destructive.
  "item.set_default",
  // — item.set_opening_verify toggles whether the item is included in Opening
  //   Phase-2 verification (migration 0089); the toggle propagates Opening mirror
  //   create/deactivate across every location's am_prep template. Auto-derive
  //   destructive=true via isDestructive().
  "item.set_opening_verify",
  // — item.set_sold_directly flags a production item as sold-directly + sets sell portion/unit
  //   (Recipe Stage refinement, migration 0105). GM+ (menu_price MoO+). Auto-derive destructive.
  "item.set_sold_directly",
  // — prep_section.update renames a section's display label (MoO+, all-locations).
  "prep_section.update",
  // — prep_section.create adds a section to the registry (MoO+, all-locations).
  "prep_section.create",
  // — prep_section.disable deactivates a section + cascades its active lines to Misc (MoO+).
  "prep_section.disable",
  // — prep_section.reorder swaps a section's display_order with a neighbor (MoO+).
  "prep_section.reorder",
  // — unit.create adds a unit to the standardized registry (MoO+).
  "unit.create",
  // — section_question.create adds a non-inventory section question (MoO+) +
  //   propagates a line onto every prep list with that section.
  "section_question.create",
  // — section_question.disable deactivates a section question + its propagated lines (MoO+).
  "section_question.disable",
  // — item_question.create adds a non-inventory question to an item (MoO+) +
  //   propagates a line onto every prep list where the item appears.
  "item_question.create",
  // — item_question.disable deactivates an item question + its propagated lines (MoO+).
  "item_question.disable",
  // — the two EDIT actions for the same questions (2026-08-21 sweep). Their own
  //   create/ and disable/ siblings four lines up were already registered, so
  //   until now a forensic filter asking "who changed the prep questions?"
  //   returned every ADD and every REMOVAL and silently missed every EDIT — the
  //   one that changes what a question ASKS without changing that it exists.
  //   Both are grep-invisible at the call site (routed through
  //   lib/admin/templates.ts's `args.auditAction` variable), which is why the
  //   pair was missed when the siblings were registered.
  "section_question.update",
  "item_question.update",

  // Checklist completion correction (per SPEC_AMENDMENTS.md C.28)
  // — destructive because they alter operational/accountability record.
  // Auto-derived destructive=true on the audit row via isDestructive().
  "checklist_completion.revoke",
  "checklist_completion.tag_actual_completer",

  // Cross-user mark-not-done by authority (per SPEC_AMENDMENTS.md C.55)
  // — a KH+ actor reopening a false completion on someone else's row,
  // bounded by actor.level >= completer current level (at-or-below,
  // peers included). Distinct action from checklist_completion.revoke
  // (C.28's self-only post-60s revoke) so the audit trail separates
  // self-correction from authority-correction. Auto-derived
  // destructive=true on the audit row via isDestructive().
  "checklist_completion.revoke_by_authority",

  // Opening Phase 2 per-item prep revoke (C.53 §8.4 Lane D).
  // — destructive because it withdraws a saved prep completion from the
  // operational/accountability record. Distinct from closing's
  // "checklist_completion.revoke": Phase 2 owns its own thin revoke lib
  // (revokePhase2Completion) with a hierarchical permission gate and a
  // prep-specific reason vocabulary (quick_reenter / re_enter_count / other,
  // per migration 0057). The SILENT quick-window self-revert writes NO audit
  // row — only the STRUCTURED path emits this action.
  "opening.phase2.revoke",

  // Report post-submission update (per SPEC_AMENDMENTS.md C.46 A7)
  // — destructive because it's an additive correction to a submitted
  // report. Audit row is emitted from inside submit_am_prep_atomic RPC
  // (atomic with chain write); RPC-side INSERT into audit_log explicitly
  // sets destructive=true rather than relying on JS-side audit() helper's
  // auto-derive. The action name lives here so future generalization to
  // other report types (Cash Report, Opening Report, Mid-day Prep — per
  // C.46 A9) reuses the same destructive registration. isDestructive()
  // returns true for "report.update" via the registry membership check.
  "report.update",

  // Migration-emitted grant rewrite on public.users (0198, LRA-001/214): a change to who may
  // read or write which columns is an alteration of the accountability perimeter itself.
  "security.grants_change",
  // Migration-emitted (0307, audit W07 B053): managers promoted before the fix are marked email-verified in bulk —
  // a change to who can sign in with email + password, so it belongs in the accountability record.
  "user.email_vouch_backfill",
  // SQL-only 0201 bundle: changes the shared purchase and costing basis; literal true in RPC.
  "sku.angel_import",

  // Closing auto-finalize without manual confirmation (Build #3 PR 1).
  // — destructive because the operational record transitions to
  // 'auto_finalized' without the closer's PIN-attestation. Three release
  // sources distinguished via metadata.release_source:
  //   'opener'           — opener tapped Release UI (PR 4)
  //   'system_auto'      — pg_cron / lazy-eval picked up an overdue closing
  //   'migration_backfill' — one-shot backfill of pre-PR-1 stranded v1
  //                        instances (migration 0046; CHECK constraint on
  //                        finalized_at_actor_type does NOT include this
  //                        — it lives in audit metadata only).
  "closing.released_unfinalized",

  // Report drop / un-claim (Build #3 PR 1).
  // — destructive because it releases an in-progress instance back to
  // unclaimed; assignment_locked instances cannot be self-dropped. Audit
  // metadata captures prior_assigned_to, prior_assignment_locked, and
  // dropped_reason for forensic chain. Pattern over time: someone
  // dropping reports they self-initiated often = capacity/attention
  // signal (per design doc §4.5).
  "report.drop",

  // Audit forensic recovery (Build #3 PR 2 — added during C.49 seed remediation).
  // Distinct from audit.metadata_correction:
  //   audit.metadata_correction = correcting wrong/incomplete metadata on an
  //                               existing audit row (entries already exist
  //                               but carry stale or incorrect context)
  //   audit.gap_recovery        = backfilling forensic record for changes that
  //                               landed WITHOUT any audit row (mid-run failure,
  //                               race condition, etc.); the supplemental row
  //                               documents the orphaned changes after the fact
  // Schema convention: metadata.recovery_type, metadata.failed_run_error,
  // metadata.orphaned_changes (op-by-op array), metadata.resolving_audit_row_id
  // (forward link to the row that completed the work in the recovery run).
  "audit.gap_recovery",
  // checklist_completion.restore = migration 0196's ONE-TIME reversal of 0176's collapse
  //   (342 Phase 1 rows un-superseded). SQL-emitted; the migration sets destructive=true literally.
  "checklist_completion.restore",
  // pm_report.eval_duplicate_collapse = migration 0309's ONE-TIME supersede of the older duplicate live v1
  //   evaluations (keep the newest, W09-4 a). SQL-emitted; the migration sets destructive=true literally.
  "pm_report.eval_duplicate_collapse",

  // ── Product identity (0179–0181; sim P2 sweep, 2026-08-21) ────────────────
  // The registry gap the product-identity sim filed. Every one of these is a
  // GM+ human act that re-points shared operational config — and this family is
  // load-bearing in a way the SKU catalog is not, because one pointer decides
  // which vendor's ounces and dollars every recipe, count and order walk means.
  // Forensic-filter only: step-up on /admin/products is already enforced by
  // path, so nothing about who may do these changes.
  // — product.create adds a raw identity above the SKU catalog (GM+). The
  //   registry analog of item.create / vendor_item.create, both already here.
  "product.create",
  // — member_attach / member_detach move a SKU under or out from a product,
  //   which changes what a recipe pinned to that product will resolve to.
  //   Same blast radius as item_component.add/remove, already here.
  "product.member_attach",
  "product.member_detach",
  // — primary_set re-points which member a product means at a location. This is
  //   THE pointer the whole layer exists to control; a wrong one silently
  //   re-costs the menu. Location-bound at both layers since the T0 tenancy fix.
  "product.primary_set",
  // — unit_oz_set owns the count-denominated basis (AGENTS.md: "A PRODUCT OWNS
  //   unit_oz, NOT A PACK"). Editing it re-denominates every count-based recipe
  //   line for that identity at once. Mirrors item_par.update's rationale.
  "product.unit_oz_set",
  // — set_active is retirement: Juan declaring "we stop buying this identity".
  //   It refuses at resolution rung 0, suppresses par'd member SKUs from the
  //   order walk and turns pinned recipe lines red. Deliberately deferred by the
  //   retirement PR (#283) to this sweep; the exact analog of
  //   vendor_item.deactivate, already here.
  "product.set_active",

  // ── Weight provenance (0179 quartet; same sweep) ──────────────────────────
  // A weight fill writes the oz basis that every cost, depletion and variance
  // number divides by — the most numerically consequential edit in the admin
  // console, and the one the costing board's `unweighed` status exists to
  // refuse until a human does it. Both are human acts on shared config, so both
  // belong here by the same criterion as vendor_item.update.
  // (sku.weight_fill predates the product arc — PR #163 — so it is NOT one of
  // the seven the sim filed; it is an older instance of the identical gap,
  // swept here because splitting the pair would leave the weight board half
  // filterable.)
  "sku.weight_fill",
  "item.weight_fill",

  // ── Basis-altering edits (lead ruling on the 2026-08-21 sweep) ────────────
  // Both alter a BASIS other data silently depends on — the registry's own
  // criterion — and since membership is forensic-only (see the header), there is
  // no behavioural risk in flagging them.
  // — sku.pack_chain_update replaces a SKU's whole active pack chain, which IS
  //   the oz denominator every cost, depletion and variance number divides by.
  //   `vendor_item.update` has been registered since the catalog shipped; a
  //   chain edit moves the same arithmetic harder, and it is the write whose
  //   flat-field mirror going stale silently splits the cost board from the
  //   catalog screens (the defect this PR's second commit fixes).
  "sku.pack_chain_update",
  // ── Shop versions (catalog Phase 2a, 0259) ─────────────────────────────────
  // — sku.pack_version_save: a human saves a pack chain version (a shop's own, the global default,
  //   or a Restore). The same basis-altering act as sku.pack_chain_update, scoped.
  "sku.pack_version_save",
  // — sku.pack_version_retire: a shop goes "back to default"; the global chain answers for it again.
  "sku.pack_version_retire",
  // — sku.price_lane_retire: a shop's own price retired; the global price answers again.
  //   (A shop price itself is vendor_item.price_recorded, like every recorded price.)
  "sku.price_lane_retire",
  // — item.set_type changes an item's semantic CLASS, which re-routes how every
  //   downstream reader treats it (what it can be counted in, whether it is a
  //   production output, which surfaces list it). Same shape as the registered
  //   item.set_sold_directly / item.set_default, which flip narrower flags.
  "item.set_type",

  // ── Dynamic Pars (2026-08-22) ─────────────────────────────────────────────
  // The criterion (this file's header): destructive = a HUMAN act altering shared
  // operational config or the accountability record. Both of these are a human moving a
  // par — the same edit vendor_item.update has covered since the catalog shipped, reached
  // by a different affordance. Forensic-filter only: membership changes what is FINDABLE,
  // never what is PERMITTED (step-up is route-gated, and these routes take none — plan D2).
  // Placed after the 2026-08-21 sweep blocks rather than mid-sweep so the product-identity
  // quartet and its weight/basis riders stay one contiguous narrative.
  // — par.suggestion_accept: a manager taking the machine's number. Writes
  //   location_sku_settings' HUMAN par lane at (sku, location, day-class) and clears the pin.
  "par.suggestion_accept",
  // — par.auto_tune_revert: a manager undoing an applied auto-move. Writes the human lane,
  //   nulls the auto column, and SETS the pin. Consumes the weekly budget (r2-8 final).
  "par.auto_tune_revert",

  // ── Barcode forget at the receiving door (V3-B, 2026-09-16) ───────────────
  // The asymmetric half of the pair. `sku.barcode.taught` is a recognition aid and sits in
  // the non-destructive list; THIS one removes a live code from every future lookup, so the
  // next receiver scanning that case gets the unknown-code sheet instead of the line — a
  // human act that changes shared operational behaviour, which is this registry's criterion.
  // Soft delete (`forgotten_at`), so the row survives for the audit trail; membership here is
  // forensic-only and grants or withholds nothing (see the header).
  "sku.barcode.forgotten",

  // ── Catering test-data purge (0193, 2026-09-05) ───────────────────────────
  // catering.test_data_purge = the ONE-TIME migration-only purge of builder test artifacts
  //   (0193, Juan's ruling 2026-09-05: "the law is for the people using it, not for us making
  //   it"). Emitted from SQL only — no TypeScript call site exists or may exist; listed here so
  //   the vocabulary stays closed and the row reads destructive=true in the admin hub.
  "catering.test_data_purge",

  // ── Toast duplicate snapshot cleanup (0351, 2026-11-19) ───────────────────
  // toast.snapshot_dedup = one batch of exact duplicate Toast snapshot payloads deleted by
  //   toast_snapshot_dedup_apply under a stamped manifest (Juan's ruling 2026-11-16). Emitted
  //   from SQL only, one row per apply transaction; no TypeScript call site exists or may
  //   exist. Every deleted snapshot keeps its identity, hash and run memberships in
  //   toast_snapshot_registry.
  "toast.snapshot_dedup",

  // ── Report recipients + digest settings (0220, 2026-10-07) ────────────────
  // Who receives the closing / unified / catering digests (and, from the exports PR, the
  // accountant package) is shared operational config: a human adding, editing or switching
  // off a recipient row, or moving the catering digest time, changes where the business's
  // numbers go. Forensic-only membership, like every entry here.
  "report_recipient.create",
  "report_recipient.update",
  "report_recipient.deactivate",
  "report_settings.update",

  // Password vault (0235): a human changes a shared or personal entry or its secret. The
  // metadata names the entry (shared) or its id (personal); the secret is never in a row.
  "vault_entry.create",
  "vault_entry.update",
  "vault_entry.deactivate",
  "vault_secret.rotate",

  // Bulk / sensitive
  "reports.bulk_export",
  "reports.bulk_correct",
  "audit.retention_change",

  // v2 placeholder — scoped permission grants are not in foundation
  "permissions.grant",
  "permissions.revoke",
] as const;

export type DestructiveAction = (typeof DESTRUCTIVE_ACTIONS)[number];

export function isDestructive(action: string): action is DestructiveAction {
  return (DESTRUCTIVE_ACTIONS as readonly string[]).includes(action);
}
