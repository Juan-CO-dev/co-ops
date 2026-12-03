/**
 * Catering refunds Part B2 — customer and staff refund email: the CLIENT-SAFE contract (no I/O, no server import, no
 * env read except through an `env` argument, NO renderer: copy lives in ./refund-notices-render.ts [O2-17]).
 * The database authority is migration 0362 (`catering_refund_notice_*`); this module mirrors its closed lists and
 * tables as data, each pinned to the SQL by a twin test (tests/catering-refund-notices-shared.test.ts).
 *
 * Plan PLAN-refundB23.md revision 3 section 2 under CC's build rulings BB0-BB11 and Juan 2026-11-29:
 *   Q1  no automatic customer email after a refund fails or is canceled after a receipt: staff are told (Y9 final);
 *   Q2  ONE reply-to address for both shops, env `CATERING_REFUND_REPLY_TO`; unset = no reply-to header (the receipt
 *       still goes, and says "Contact <shop>" instead of "reply to this email"). No address lives in the repo.
 */
import { allowlistMatches } from "@/lib/portal/magic-link-shared";

// ── The switches the app reads (server env, passed in) ───────────────────────────────────────────────────
/** The customer allowlist: unset / empty = closed to everyone; `*` = every customer; a list = exactly those. */
export const REFUND_EMAIL_ALLOWLIST_ENV = "CATERING_REFUND_EMAIL_ALLOWLIST";
/** The staff switch: exactly "1" = staff notices may be sent. */
export const REFUND_STAFF_EMAIL_ENV = "CATERING_REFUND_STAFF_EMAIL";
/** Juan Q2: ONE reply-to for both shops (a `refund@` mailbox). Unset or not an address = no reply-to header. */
export const REFUND_REPLY_TO_ENV = "CATERING_REFUND_REPLY_TO";

// ── The closed lists (0362's CHECKs) ─────────────────────────────────────────────────────────────────────
export const REFUND_NOTICE_KINDS = [
  "customer_receipt", "staff_unconfirmed", "staff_credential_held", "staff_released", "staff_attached",
  "staff_dashboard_refund", "staff_unmatched_refund", "staff_late_after_release", "staff_reversal", "staff_tell_customer",
  "customer_reversal",
] as const;
export type RefundNoticeKind = (typeof REFUND_NOTICE_KINDS)[number];
/** The kinds that go to the CUSTOMER (the payer, B2-8). `customer_reversal` is reserved: never produced while Q1 = no. */
export const REFUND_CUSTOMER_KINDS: readonly RefundNoticeKind[] = ["customer_receipt", "customer_reversal"];
export const isCustomerKind = (k: string): boolean => (REFUND_CUSTOMER_KINDS as readonly string[]).includes(k);

export const REFUND_NOTICE_STATES = [
  "new", "held", "scheduled", "deferred", "possibly_sent",
  "accepted", "suppressed", "withheld", "obsolete", "no_recipient", "timeout", "too_late", "send_failed", "delivery_unknown",
] as const;
export type RefundNoticeState = (typeof REFUND_NOTICE_STATES)[number];
export const REFUND_NOTICE_TERMINAL: readonly RefundNoticeState[] = [
  "accepted", "suppressed", "withheld", "obsolete", "no_recipient", "timeout", "too_late", "send_failed", "delivery_unknown",
];

/** Every reason a terminal state may carry (0362 `catering_refund_notices_reason`). */
export const REFUND_NOTICE_REASONS = {
  suppressed: ["email_off", "allowlist_closed", "not_allowlisted", "portal_allowlist", "staff_email_off", "no_payer", "payer_mismatch",
    "shop_mismatch", "no_live_revision", "no_address", "customer_inactive", "recipient_changed", "refund_changed", "payment_ineligible",
    "recipient_unauthorized", "currency_unsupported"],
  /** [GG5] Starting a staff notice for a non-success status keeps later recovery staff-only, including after a send refusal. */
  withheld: ["refund_failed", "refund_canceled", "failure_notified"],
  /** [FX-2] a staff row whose address another delivery of the SAME occurrence already froze; [GG4] a reversal notice
   *  whose refund was back to `succeeded` when it went obsolete (otherwise no reason). */
  obsolete: ["duplicate_destination", "recovered"],
  timeout: ["evaluation_timeout", "held_too_long"],
  delivery_unknown: ["cutoff_reached", "withdrawn_after_attempt", "provider_context_changed", "envelope_changed", "key_conflict"],
} as const;

// ── Table S [BB8]: one closed mapping of the mirror's status (twin of catering_refund_notice_status_class) ─
export type RefundStatusClass = "success" | "final_failure" | "waiting";
export function refundNoticeStatusClass(status: string | null | undefined): RefundStatusClass {
  if (status === "succeeded") return "success";
  if (status === "failed" || status === "canceled") return "final_failure";
  return "waiting";
}
/** The word a staff notice uses (twin of catering_refund_notice_status_word); a raw unknown value is never printed. */
export type RefundStatusWord = "succeeded" | "failed" | "canceled" | "needs_action" | "processing" | "unknown";
export function refundNoticeStatusWord(status: string | null | undefined): RefundStatusWord {
  if (status === "succeeded") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "canceled") return "canceled";
  if (status === "requires_action") return "needs_action";
  if (status == null || status === "pending") return "processing";
  return "unknown";
}

// ── Table 2.6a [AA7]: the ONE recipient table, as data (twin of catering_refund_notice_recipient_row) ────
export type RefundRecipientRow = "C" | "Q" | "D" | "U" | "L" | "R";
export const REFUND_NOTICE_RECIPIENT_ROWS: Readonly<Record<RefundNoticeKind, RefundRecipientRow>> = {
  customer_receipt: "C",
  customer_reversal: "C",
  staff_unconfirmed: "Q",
  staff_credential_held: "Q",
  staff_released: "Q",
  staff_attached: "Q",
  staff_dashboard_refund: "D",
  staff_unmatched_refund: "U",
  staff_late_after_release: "L",
  staff_reversal: "R",
  staff_tell_customer: "R",
};
/** What each row means (the runbook and the panel read this; the SQL resolver implements it). */
export const REFUND_RECIPIENT_ROW_MEANING: Readonly<Record<RefundRecipientRow, string>> = {
  C: "the payer only (the customer on the payment, checked against the live revision of the quote)",
  Q: "the issuer of that request + the contact",
  D: "the contact only",
  U: "the issuer of the named request + the contact (only the contact when the refund names no request of this payment)",
  L: "the issuer of the named (released) request + the contact",
  R: "the bound request's issuer + the contact; else the named request's issuer + the contact; else the contact only",
};

// ── Table 2.3b [B2-21]: which receipt terminals raise `staff_tell_customer` (twin of catering_refund_notice_tells) ─
export function refundNoticeTells(state: string, reason: string | null): boolean {
  switch (state) {
    case "suppressed":
      return ["no_payer", "payer_mismatch", "shop_mismatch", "no_live_revision", "no_address", "customer_inactive",
        "recipient_changed", "refund_changed", "payment_ineligible", "currency_unsupported"].includes(reason ?? "");
    case "timeout": case "too_late": case "send_failed": case "delivery_unknown":
      return true;
    default:
      return false;
  }
}

/**
 * The words staff see for a terminal (panel, staff mail): one closed group per row of 2.3b. Each group has an en + es
 * key `catering.refunds.notice.reason.<group>`.
 */
export const REFUND_NOTICE_REASON_GROUPS = [
  "sent", "not_on", "who", "changed", "refund_failed", "refund_canceled", "not_shown", "nobody", "checked_in_time",
  "too_late", "refused", "maybe_sent", "unauthorized", "currency", "duplicate", "failure_notified",
] as const;
export type RefundNoticeReasonGroup = (typeof REFUND_NOTICE_REASON_GROUPS)[number];
export function refundNoticeReasonGroup(state: string, reason: string | null): RefundNoticeReasonGroup | null {
  if (state === "accepted") return "sent";
  if (state === "suppressed") {
    if (["email_off", "allowlist_closed", "not_allowlisted", "portal_allowlist", "staff_email_off"].includes(reason ?? "")) return "not_on";
    if (["recipient_changed", "refund_changed", "payment_ineligible"].includes(reason ?? "")) return "changed";
    if (reason === "recipient_unauthorized") return "unauthorized";
    if (reason === "currency_unsupported") return "currency";
    return "who";
  }
  if (state === "withheld") return reason === "refund_canceled" ? "refund_canceled" : reason === "failure_notified" ? "failure_notified" : "refund_failed";
  if (state === "obsolete") return reason === "duplicate_destination" ? "duplicate" : "not_shown";
  if (state === "no_recipient") return "nobody";
  if (state === "timeout") return "checked_in_time";
  if (state === "too_late") return "too_late";
  if (state === "send_failed") return "refused";
  if (state === "delivery_unknown") return "maybe_sent";
  return null;
}

// ── The env decisions, made by the worker on the EXACT address the row carries [AA4] [B2-10] ──────────────
export type RefundCustomerGate = "open" | "allowlist_closed" | "not_allowlisted" | "portal_allowlist";
/**
 * The customer's allowlists, in the `orderUpdateDelivery` order (the house delivery switch is SQL's, read in the
 * statement that inserts the row and again at decide / begin_io). Unset or empty = closed to everyone; `*` = every
 * customer; a list = exactly those; then PORTAL_MAGIC_LINK_ALLOWLIST (its own default when unset). Anything this
 * cannot read is `allowlist_closed`, never open.
 */
export function refundNoticeDelivery(input: { allowlist: string | undefined; portalAllowlist: string | undefined; email: string | null }): RefundCustomerGate {
  try {
    // [GG7] never trim the LIST with JS (a trailing newline would vanish before the entry check the SQL would refuse)
    const list = input.allowlist ?? "";
    if (trimSpaces(list) === "" || !input.email) return "allowlist_closed";
    if (!refundAllowlistValid(list)) return "allowlist_closed";
    if (!allowlistMatches(list, input.email)) return "not_allowlisted";
    if (!allowlistMatches(input.portalAllowlist, input.email)) return "portal_allowlist";
    return "open";
  } catch {
    return "allowlist_closed";
  }
}
/**
 * [FX-8] [GG7] [HH3] EVERY entry of the refund allowlist is `*` or a PLAIN-ASCII address the SQL would accept; empty
 * pieces between commas (spaces only) are ignored; any other token makes the whole list malformed, and a malformed list
 * is `allowlist_closed`, never open (a valid matching entry beside a malformed one does not open the gate).
 * [HH3] An entry with any character outside U+0001-U+007F is malformed: on ASCII the database's `lower()` maps one code
 * point to one and its [:space:] / [:cntrl:] are the same under ICU and C, so this check and its SQL statement
 * (`octet_length(t) = char_length(t) and catering_refund_notice_address(t) is not null`, 0362's comment beside the
 * validator) give the same answer on every token, on PGlite and on the sim alike. Recipient addresses are not judged here.
 */
export function refundAllowlistValid(list: string): boolean {
  const entries = list.split(",").map(trimSpaces).filter((x) => x !== "");
  return entries.length > 0 && entries.every((x) => x === "*" || (isPlainAscii(x) && refundNoticeAddressValid(x)));
}
/** [HH3] Every code point in U+0001-U+007F (U+0000 cannot reach Postgres text; it is refused by the class below too). */
export const isPlainAscii = (x: string): boolean => /^[\x01-\x7f]*$/.test(x);

/** `btrim(x)`: Postgres trims SPACES only (a tab or a newline stays, and the class below refuses it). */
const trimSpaces = (x: string): string => x.replace(/^ +| +$/g, "");
/**
 * 0362's pattern `^C+@C+\.C+$` with C = `[^[:space:][:cntrl:]@<>,;"()]`, where `[:space:]` / `[:cntrl:]` are EXACTLY the
 * code points the SIM database classifies so (Postgres 17, ICU en_US.UTF-8, read from every code point on
 * 2026-11-29): U+0001-U+0020, U+007F-U+00A0, U+1680, U+2000-U+200A, U+2028-U+2029, U+202F, U+205F, U+3000. The harness
 * database (PGlite) refuses a strict SUBSET of these (not U+00A0, U+1680, U+2007, U+202F), so the twin is never laxer
 * than either: the census test pins both. U+0000 cannot reach Postgres text and is refused too.
 */
const SQL_ADDRESS = /^[^\x00-\x20\x7f-\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000@<>,;"()]+@[^\x00-\x20\x7f-\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000@<>,;"()]+\.[^\x00-\x20\x7f-\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000@<>,;"()]+$/;
/**
 * [GG7] The TS twin of 0362 `catering_refund_notice_address(x) is not null` ON ASCII: `btrim` (spaces only), the
 * pattern, at most 254 code points. [HH3] It is EXACT only on plain-ASCII tokens: the sim's ICU `lower()` EXPANDS some
 * code points (U+0130 -> `i` + U+0307), so a non-ASCII token's length after `lower` can exceed its raw length. The one
 * caller (the allowlist entry check) therefore refuses every non-ASCII entry before asking this. One table test feeds
 * the same tokens to both sides (PGlite and the sim) and asserts identical answers.
 */
export function refundNoticeAddressValid(raw: string | null | undefined): boolean {
  const v = trimSpaces(raw ?? "");
  return SQL_ADDRESS.test(v) && [...v].length <= 254;
}
export type RefundStaffGate = "open" | "staff_email_off";
export function refundStaffDelivery(input: { staffSwitch: string | undefined }): RefundStaffGate {
  return input.staffSwitch === "1" ? "open" : "staff_email_off";
}

const ADDRESS = /^[^\s@<>,;"()]+@[^\s@<>,;"()]+\.[^\s@<>,;"()]+$/;
/** Juan Q2: the ONE reply-to (both shops). A malformed value is treated as unset (no header; the send still goes). */
export function refundReplyTo(env: Record<string, string | undefined>): string | null {
  const v = env[REFUND_REPLY_TO_ENV]?.trim().toLowerCase() ?? "";
  return v !== "" && v.length <= 254 && ADDRESS.test(v) ? v : null;
}

// ── The panel's "Customer email" line (B2-18) ─────────────────────────────────────────────────────────────
export type RefundCustomerEmailLine =
  | { key: "baseline" }
  | { key: "waiting" }
  | { key: "will_send"; at: string | null }
  | { key: "sending" }
  | { key: "sent"; at: string | null }
  | { key: "not_sent"; group: RefundNoticeReasonGroup }
  | { key: "maybe_sent" }
  | { key: "none" };
/**
 * One receipt row of 0362 `catering_refund_notice_summary` -> the line under its Stripe refund. Never an address.
 * `tell` adds "Tell the customer" beside a YES reason once the tell was raised.
 */
export function refundCustomerEmailLine(r: { baseline: boolean; receipt_state: string | null; receipt_reason: string | null;
  send_not_before: string | null; settled_at: string | null }): RefundCustomerEmailLine {
  if (r.baseline) return { key: "baseline" };
  switch (r.receipt_state) {
    case null: case undefined: return { key: "none" };
    case "new": case "held": case "deferred": return { key: "waiting" };
    case "scheduled": return { key: "will_send", at: r.send_not_before };
    case "possibly_sent": return { key: "sending" };
    case "accepted": return { key: "sent", at: r.settled_at };
    case "delivery_unknown": return { key: "maybe_sent" };
    default: return { key: "not_sent", group: refundNoticeReasonGroup(r.receipt_state, r.receipt_reason) ?? "not_shown" };
  }
}

/** The Resend idempotency key of one delivery row (frozen by 0362's begin_io; this is the same shape, for tests). */
export const refundNoticeIdempotencyKey = (noticeId: string): string => `catering-refund-notice:${noticeId}`;

/**
 * Resend's answer -> settle's outcome (B2-11; codes from resend.com/docs/api-reference/errors, fetched 2026-11-29,
 * sha256 8113070f... in SCR/refundB2-docs/). A DEFINITE refusal is a 4xx that says the request itself is wrong and
 * was not processed; everything else (409 concurrent / resource_locked, 429, 5xx, no id, a timeout, an unknown code)
 * is `uncertain`: nothing is assumed, the row stays possibly sent.
 */
export const RESEND_DEFINITE_REFUSALS: readonly string[] = [
  "invalid_idempotency_key", "validation_error", "missing_api_key", "restricted_api_key", "suspended_api_key", "invalid_permission", "not_found",
  "method_not_allowed", "invalid_attachment", "invalid_parameter", "missing_required_field", "missing_required_parameter",
];
export type RefundSettleOutcome = "accepted" | "refused" | "conflict" | "uncertain";
export function refundSettleOutcome(answer: { id?: string } | { error: string; code?: string } | null | undefined): RefundSettleOutcome {
  if (!answer) return "uncertain";
  if ("id" in answer && typeof answer.id === "string" && answer.id !== "") return "accepted";
  const code = "code" in answer ? answer.code : undefined;
  if (code === "invalid_idempotent_request") return "conflict";
  if (code && RESEND_DEFINITE_REFUSALS.includes(code)) return "refused";
  return "uncertain";
}
