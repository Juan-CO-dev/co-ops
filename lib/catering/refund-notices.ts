/**
 * Catering refunds Part B2 — the notices worker. SERVER-ONLY. THE SOLE SENDER OF B2: the only module that imports
 * `sendEmail` for a refund notice. The database authority is migration 0362; nothing here decides a state, it asks.
 *
 * ONE PASS (`runRefundNotices`, called by app/api/cron/catering-refund-notices/route.ts):
 *   0362 `_begin`   the install check, the claim (330 s), the scan, the due rows LEASED with their render inputs;
 *                   while notices are recorded OFF, or the app's observation switch is off (maintenance), it runs the
 *                   dated ends only and answers why it claimed nothing [BB7];
 *   per row         an undecided row: the env gate evaluated on EXACTLY the address the row carries, then `_decide`
 *                   [AA4] [BB3]; a decided staff row: render, `_begin_io`, the provider, `_settle`; a receipt: first a
 *                   COMPLETE B1 read through B1's own worker path (`runRefundRead`, 20 s budget), then the same [Y2];
 *   0362 `_end`     the pass-end stamp; releases the run lease and the row leases.
 * Rules: no read or `_begin_io` starts with less than 30 s of the budget left; the provider call follows a `go` at
 * once; the worker stops WAITING for an answer after 15 s (the answer is then `uncertain` and the row stays possibly
 * sent: this is a wait limit, the request may stay in flight until the invocation's maxDuration ends it) [AA1].
 * Every `sendEmail` gets an explicit `to` (the frozen address the row carries, the same string `_begin_io` checked),
 * an explicit `from`, the reply-to or none, and the frozen key. `lib/email.ts` is unchanged.
 * Addresses never reach a log, an audit row or a heartbeat; the audit rows carry ids, kind, outcome and attempt only.
 */
import "server-only";

import { createHash } from "node:crypto";

import { getServiceRoleClient } from "@/lib/supabase-server";
import { sendEmail, teamFrom } from "@/lib/email";
import { audit } from "@/lib/audit";
import { TENANT_NAME } from "@/lib/tenant";
import { configuredOrigin } from "@/lib/landing/host-shared";
import { refundSchemaMissing, runRefundRead } from "@/lib/catering/refund-observe";
import {
  isCustomerKind, refundNoticeDelivery, refundReplyTo, refundSettleOutcome, refundStaffDelivery, refundNoticeReasonGroup,
  REFUND_EMAIL_ALLOWLIST_ENV, REFUND_STAFF_EMAIL_ENV, type RefundNoticeKind, type RefundStatusWord,
} from "@/lib/catering/refund-notices-shared";
import {
  renderCustomerReceipt, renderCustomerReversal, renderStaffNotice, staffQuoteLink, type ReceiptSentence, type Rendered,
} from "@/lib/catering/refund-notices-render";

type ServiceClient = ReturnType<typeof getServiceRoleClient>;
type Env = Record<string, string | undefined>;

/** 0362 is missing (or its grants are not as written): the route answers 503 `notices_unavailable`. */
export class NoticesUnavailableError extends Error {
  constructor(public fn: string) {
    super("notices_unavailable");
    this.name = "NoticesUnavailableError";
  }
}

/** The non-secret fingerprint of the provider key (16 hex of sha256): a key change between attempts is seen [A-13]. */
export function providerFingerprint(apiKey: string): string {
  return createHash("sha256").update(`co-ops:resend:${apiKey}`, "utf8").digest("hex").slice(0, 16);
}

/** One row of `_begin`'s lease list (0362 catering_refund_notice_render). */
export interface NoticeRow {
  notice_id: string;
  kind: RefundNoticeKind;
  state: string;
  attempts: number;
  language: "en" | "es" | "en+es";
  decided: boolean;
  refund_id: string | null;
  request_id: string | null;
  payment_id: string;
  amount_cents: number | null;
  currency: string | null;
  shop_name: string | null;
  order_code: string | null;
  event_date: string | null;
  quote_id: string | null;
  greeting: string | null;
  resolver_name: string | null;
  releasable_at: string | null;
  status_word: RefundStatusWord | null;
  sentence_key: string | null;
  tell_group: "not_sent" | "maybe_sent" | null;
  tell_reason: string | null;
  unmatched_case: "paid_by_other" | "never_sent" | "does_not_match" | null;
  address: string | null;
  address_fp: string | null;
  principal: string | null;
  envelope: Envelope | null;
  sent_to: string | null;
  sent_from: string | null;
  sent_reply_to: string | null;
  provider_fp: string | null;
  idempotency_key: string | null;
}
export interface Envelope { to: string; from: string; reply_to: string | null; subject: string; html: string; text: string }

/** Counts only (the heartbeat carries this; never an id or an address). */
export interface NoticeCounts {
  claimed: boolean;
  reason: string | null;
  leased: number;
  decided: number;
  moved: number;
  admitted: number;
  accepted: number;
  refused: number;
  conflict: number;
  uncertain: number;
  noCall: number;
  rerender: number;
  readIncomplete: number;
  /** [FX-10] reads that THREW (counted in readIncomplete too). */
  readThrew: number;
  /** [FX-10] rows whose work threw (the pass went on). */
  rowErrors: number;
  /** [Fable F16] rows with no amount (skipped, never rendered as $0.00). */
  noAmount: number;
  skippedForTime: number;
  notConfigured: number;
  claimLost: number;
  notices_off: number;
  settled: Record<string, number>;
  passEndStamped: boolean;
}

export interface RunNoticesOptions {
  /** Absolute epoch-ms deadline of the whole pass (the route's budget). */
  deadlineMs: number;
  /** The server env (read by the caller; passed so the worker reads nothing else). */
  env: Env;
  /** The app's observation switch is off: `_begin` runs the dated ends only [BB7]. */
  maintenance?: boolean;
  limit?: number;
  /** Test seams: the transport and the read. Production passes neither. */
  send?: typeof sendEmail;
  read?: typeof runRefundRead;
  /** The reply wait limit (15 s). */
  waitMs?: number;
}

const MIN_LEFT_MS = 30_000;
const READ_BUDGET_MS = 20_000;

async function rpc<T>(sb: ServiceClient, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await sb.rpc(fn, args);
  if (error && refundSchemaMissing(error)) throw new NoticesUnavailableError(fn);
  if (error) throw new Error(`${fn}: ${error.code ?? "error"}`);
  return data as T;
}

/** The row's amount is known (Fable F16: a row without one is skipped, never rendered as $0.00). */
function render(row: NoticeRow & { amount_cents: number }, ctx: { replyTo: string | null; origin: string | null }): Rendered {
  if (row.kind === "customer_receipt") {
    return renderCustomerReceipt({ tenantName: TENANT_NAME, greeting: row.greeting, amountCents: row.amount_cents, currency: row.currency,
      eventDate: row.event_date, shopName: row.shop_name, hasReplyTo: ctx.replyTo !== null });
  }
  if (row.kind === "customer_reversal") {
    return renderCustomerReversal({ tenantName: TENANT_NAME, greeting: row.greeting, amountCents: row.amount_cents, currency: row.currency, shopName: row.shop_name });
  }
  const [, sentence] = (row.sentence_key ?? "").split(":");
  return renderStaffNotice({
    kind: row.kind, language: row.language === "es" ? "es" : "en", amountCents: row.amount_cents, currency: row.currency, orderCode: row.order_code,
    eventDate: row.event_date, shopName: row.shop_name, link: staffQuoteLink(ctx.origin, row.quote_id), releasableAt: row.releasable_at,
    who: row.resolver_name, unmatchedCase: row.unmatched_case, statusWord: row.status_word,
    receiptSentence: (sentence as ReceiptSentence | undefined) ?? null, tellGroup: row.tell_group,
    tellReason: tellReasonGroup(row.tell_reason),
  });
}

/** A tell's `tell_reason` (the receipt's reason, or its state when it has none) -> its words group (2.3b). */
export function tellReasonGroup(v: string | null): ReturnType<typeof refundNoticeReasonGroup> {
  if (!v) return null;
  if (v === "too_late" || v === "send_failed") return refundNoticeReasonGroup(v, null);
  if (v === "evaluation_timeout" || v === "held_too_long") return refundNoticeReasonGroup("timeout", v);
  return refundNoticeReasonGroup("suppressed", v);
}

/** The env gate on EXACTLY this address [AA4]: the customer's allowlists, or the staff switch. */
function envGate(row: NoticeRow, env: Env, address: string | null): string {
  if (isCustomerKind(row.kind)) {
    if (!address) return "open"; // the payer outcome decides in SQL first (B2-10)
    return refundNoticeDelivery({ allowlist: env[REFUND_EMAIL_ALLOWLIST_ENV], portalAllowlist: env.PORTAL_MAGIC_LINK_ALLOWLIST, email: address });
  }
  return refundStaffDelivery({ staffSwitch: env[REFUND_STAFF_EMAIL_ENV] });
}

/** Waits for the provider at most `ms`; after that the answer is `uncertain` (the request is NOT cancelled). */
async function withWaitLimit<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
  try {
    return await Promise.race([p, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runRefundNotices(sb: ServiceClient, opts: RunNoticesOptions): Promise<NoticeCounts> {
  const env = opts.env;
  const send = opts.send ?? sendEmail;
  const read = opts.read ?? runRefundRead;
  const waitMs = opts.waitMs ?? 15_000;
  const counts: NoticeCounts = {
    claimed: false, reason: null, leased: 0, decided: 0, moved: 0, admitted: 0, accepted: 0, refused: 0, conflict: 0, uncertain: 0,
    noCall: 0, rerender: 0, readIncomplete: 0, readThrew: 0, rowErrors: 0, noAmount: 0, skippedForTime: 0, notConfigured: 0, claimLost: 0, notices_off: 0, settled: {}, passEndStamped: false,
  };
  const b = await rpc<{ claimed: boolean; reason?: string; claim_id?: string; rows?: NoticeRow[]; settled?: Record<string, number>;
    counts?: { ends?: Record<string, number> } }>(sb, "catering_refund_notice_begin", { p_limit: opts.limit ?? 50, p_maintenance: opts.maintenance ?? false });
  counts.settled = b.settled ?? b.counts?.ends ?? {};
  if (!b.claimed || !b.claim_id) { counts.reason = b.reason ?? "not_claimed"; return counts; }
  counts.claimed = true;
  const claim = b.claim_id;
  const rows = Array.isArray(b.rows) ? b.rows : [];
  counts.leased = rows.length;

  const apiKey = env.RESEND_API_KEY?.trim() ?? "";
  const emailFrom = env.EMAIL_FROM?.trim() ?? "";
  const pfp = apiKey ? providerFingerprint(apiKey) : null;
  const replyTo = refundReplyTo(env);
  const origin = configuredOrigin(env.STAFF_ORIGIN)?.origin ?? env.NEXT_PUBLIC_APP_URL ?? null;
  const left = () => opts.deadlineMs - Date.now();

  // Staff rows first (no Stripe read), then customer rows, one payment at a time.
  const ordered = [...rows].sort((x, y) => Number(isCustomerKind(x.kind)) - Number(isCustomerKind(y.kind)) || x.payment_id.localeCompare(y.payment_id));

  /** ONE leased row. A throw inside is that row's alone [FX-10]: the caller counts it and goes on to the next row. */
  const oneRow = async (leased: NoticeRow): Promise<void> => {
    let row = leased;
    if (left() < MIN_LEFT_MS) { counts.skippedForTime++; return; }
    // ── an undecided row: decide on the exact address the row carries ──
    if (!row.decided && (row.state === "new" || row.state === "deferred")) {
      const d = await rpc<{ result: string; state?: string }>(sb, "catering_refund_notice_decide", {
        p_notice: row.notice_id, p_claim: claim, p_evaluated_fp: row.address_fp, p_evaluated_principal: row.principal,
        p_env_outcome: envGate(row, env, row.address),
      });
      if (d.result === "recipient_moved") { counts.moved++; return; }
      if (d.result === "claim_lost") { counts.claimLost++; return; }
      if (d.result === "notices_off") { counts.notices_off++; return; }
      if (d.result !== "decided") return;
      counts.decided++;
      // a staff row decided deliverable is sent in the same pass (no hold); a receipt waits for its hold. `_decide`
      // froze EXACTLY the address this row carries (the fingerprint matched), so the row is the decided one.
      if (d.state !== "scheduled" || isCustomerKind(row.kind)) return;
      row = { ...row, state: "scheduled", decided: true };
    }
    if (!["scheduled", "deferred", "possibly_sent"].includes(row.state)) return;
    const retry = row.state === "possibly_sent";
    const from = isCustomerKind(row.kind) ? emailFrom : (teamFrom() ?? emailFrom);
    if (!pfp || !from) { counts.notConfigured++; return; }
    // [Fable F16] an amount is frozen NOT NULL from the mirror; a row without one is never rendered as $0.00
    if (typeof row.amount_cents !== "number" || !Number.isFinite(row.amount_cents)) { counts.noAmount++; return; }
    const priced = row as NoticeRow & { amount_cents: number };
    if (left() < MIN_LEFT_MS) { counts.skippedForTime++; return; }

    // ── a receipt: a COMPLETE B1 read first, every attempt [Y2] ──
    let token: string | null = null;
    if (isCustomerKind(row.kind)) {
      // [FX-10] a THROWN read (an F5 / F6 error) is a read that did not end complete: D7 on a first attempt, a skip on a retry
      const r = await read(sb, row.payment_id, { deadlineMs: Date.now() + Math.min(READ_BUDGET_MS, left() - MIN_LEFT_MS / 2) })
        .catch(() => { counts.readThrew++; return null; });
      if (!r || r.result !== "complete" || !r.readToken) {
        counts.readIncomplete++;
        if (!retry) await rpc(sb, "catering_refund_notice_decide", { p_notice: row.notice_id, p_claim: claim, p_evaluated_fp: null, p_evaluated_principal: null, p_env_outcome: "read_incomplete" });
        return;
      }
      token = r.readToken;
      if (left() < MIN_LEFT_MS) { counts.skippedForTime++; return; }
    }

    // ── the envelope: a retry sends the FROZEN one unchanged; a first attempt renders from the row [AA4] ──
    const rowReplyTo = isCustomerKind(row.kind) ? replyTo : null;
    let envelope: Envelope;
    if (retry) {
      if (!row.envelope) return;
      envelope = row.envelope;
    } else {
      if (!row.address) return;
      const m = render(priced, { replyTo: rowReplyTo, origin });
      envelope = { to: row.address, from, reply_to: rowReplyTo, subject: m.subject, html: m.html, text: m.text };
    }
    const io = await rpc<{ result: string; idempotency_key?: string; attempt?: number; envelope?: Envelope }>(sb, "catering_refund_notice_begin_io", {
      p_notice: row.notice_id, p_claim: claim, p_read_token: token, p_env_outcome: envGate(row, env, retry ? row.sent_to : row.address),
      p_to: retry ? row.sent_to : row.address, p_envelope: envelope, p_from: from, p_reply_to: rowReplyTo, p_provider_fp: pfp,
      p_sentence_key: row.kind === "staff_reversal" ? row.sentence_key : null,
    });
    if (io.result === "rerender") { counts.rerender++; return; }
    if (io.result === "no_call") { counts.noCall++; return; }
    if (io.result !== "go" || !io.idempotency_key) return;
    counts.admitted++;
    const sent = io.envelope ?? envelope;
    const answer = await withWaitLimit(send({
      to: sent.to, from: sent.from, subject: sent.subject, html: sent.html, text: sent.text,
      ...(sent.reply_to ? { replyTo: sent.reply_to } : {}), idempotencyKey: io.idempotency_key,
    }), waitMs).catch(() => null);
    const outcome = answer === "timeout" ? "uncertain" : refundSettleOutcome(answer);
    counts[outcome === "accepted" ? "accepted" : outcome === "refused" ? "refused" : outcome === "conflict" ? "conflict" : "uncertain"]++;
    const rawCode = answer && answer !== "timeout" && "code" in answer ? answer.code ?? null : null;
    // [Fable F17] the provider's code is pattern-checked BEFORE it reaches the settle argument AND the audit row
    const errorCode = rawCode && /^[a-z0-9_]{1,60}$/.test(rawCode) ? rawCode : rawCode ? "unrecognised" : null;
    const messageId = answer && answer !== "timeout" && "id" in answer ? answer.id : null;
    if (outcome !== "uncertain") {
      await rpc(sb, "catering_refund_notice_settle", {
        p_notice: row.notice_id, p_claim: claim, p_outcome: outcome, p_message_id: messageId, p_error_code: errorCode,
      });
    }
    await audit({
      actorId: null, actorRole: null, action: isCustomerKind(row.kind) ? "catering.refund.customer_email" : "catering.refund.staff_email",
      resourceTable: "catering_refund_notices", resourceId: row.notice_id,
      metadata: { kind: row.kind, attempt: io.attempt ?? null, outcome, error_code: errorCode, payment_id: row.payment_id, refund_id: row.refund_id, request_id: row.request_id },
      ipAddress: null, userAgent: null,
    });
  };

  let unavailable: NoticesUnavailableError | null = null;
  try {
    for (const leased of ordered) {
      try {
        await oneRow(leased);
      } catch (e) {
        // [FX-10] one row's failure never aborts the pass: the next rows are still worked and `_end` still runs
        counts.rowErrors++;
        if (e instanceof NoticesUnavailableError) { unavailable = e; break; }
      }
    }
  } finally {
    // [FX-10] the pass end ALWAYS runs: it stamps the pass, releases the leases and derives the tells [FX-6]
    const end = await rpc<{ result?: string }>(sb, "catering_refund_notice_end", {
      p_claim: claim,
      p_counts: { leased: counts.leased, decided: counts.decided, admitted: counts.admitted, accepted: counts.accepted, rerender: counts.rerender,
        uncertain: counts.uncertain, row_errors: counts.rowErrors },
    }).catch(() => null);
    counts.passEndStamped = end?.result === "ended";
  }
  if (unavailable) throw unavailable;
  return counts;
}
