/**
 * Catering refunds Part B2 — the read models (server-only; NO mail import, NO renderer import). Two calls, each ONE
 * service-role RPC of migration 0362: the panel's notice state (`catering_refund_notice_summary`) and the inventory's
 * "Notices" section (`catering_refund_notice_inventory`). Ids, states, reasons, counts and instants only: never an
 * address, an envelope or a customer name. A missing 0362 is `not_installed` (the panel shows B1's bytes); any other
 * error is `unavailable`, never an empty answer.
 */
import "server-only";

import { getServiceRoleClient } from "@/lib/supabase-server";
import { refundSchemaMissing } from "@/lib/catering/refund-observe";
import { refundReplyTo, refundCustomerEmailLine, type RefundCustomerEmailLine } from "@/lib/catering/refund-notices-shared";

type ServiceClient = ReturnType<typeof getServiceRoleClient>;

export interface RefundNoticeRefundView {
  refundId: string;
  line: RefundCustomerEmailLine;
  /** A YES reason whose staff item was raised: the panel adds "Tell the customer". */
  tell: boolean;
}
export interface RefundNoticeQuoteView {
  quoteId: string;
  noticesOn: boolean;
  refunds: RefundNoticeRefundView[];
  staff: Array<{ kind: string; requestId: string | null; refundId: string | null; state: string; reason: string | null }>;
  coverageGaps: number;
}
export type RefundNoticeSummaryResult =
  | { status: "ok"; quotes: Map<string, RefundNoticeQuoteView> }
  | { status: "not_installed" }
  | { status: "unavailable" };

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function noticeSummaryFromRpc(raw: unknown): Map<string, RefundNoticeQuoteView> {
  const out = new Map<string, RefundNoticeQuoteView>();
  const quotes = (raw as { quotes?: unknown })?.quotes;
  if (!Array.isArray(quotes)) return out;
  for (const q of quotes as Array<Record<string, unknown>>) {
    const id = str(q.quote_id);
    if (!id) continue;
    out.set(id, {
      quoteId: id,
      noticesOn: q.notices_on === true,
      refunds: (Array.isArray(q.refunds) ? (q.refunds as Array<Record<string, unknown>>) : []).filter((r) => str(r.refund_id)).map((r) => ({
        refundId: str(r.refund_id)!,
        line: refundCustomerEmailLine({ baseline: r.baseline === true, receipt_state: str(r.receipt_state), receipt_reason: str(r.receipt_reason),
          send_not_before: str(r.send_not_before), settled_at: str(r.settled_at) }),
        tell: r.tell === true,
      })),
      staff: (Array.isArray(q.staff) ? (q.staff as Array<Record<string, unknown>>) : []).map((s) => ({
        kind: str(s.kind) ?? "", requestId: str(s.request_id), refundId: str(s.refund_id), state: str(s.state) ?? "", reason: str(s.reason),
      })),
      coverageGaps: num(q.coverage_gaps),
    });
  }
  return out;
}

/** The notice state of up to 50 quotes (their families). */
export async function loadRefundNoticeSummary(quoteIds: string[], sb: ServiceClient = getServiceRoleClient()): Promise<RefundNoticeSummaryResult> {
  if (quoteIds.length === 0) return { status: "ok", quotes: new Map() };
  const { data, error } = await sb.rpc("catering_refund_notice_summary", { p_quote_ids: quoteIds.slice(0, 50) });
  if (error) return refundSchemaMissing(error) ? { status: "not_installed" } : { status: "unavailable" };
  return { status: "ok", quotes: noticeSummaryFromRpc(data) };
}

export interface RefundNoticeInventory {
  installed: boolean;
  noticesOn: boolean;
  onSince: string | null;
  transitions: number;
  lastClaimAt: string | null;
  lastPassEndedAt: string | null;
  lastPassCounts: Record<string, number> | null;
  lastObserveAt: string | null;
  lastObserveCounts: Record<string, number> | null;
  /** [FX-7] `state:reason` -> count of rows the dated ends settled while notices were OFF or in maintenance (cumulative). */
  offSettledCounts: Record<string, number>;
  /** [FX-4] staff notices of a non-succeeded status back to succeeded before they were sent (not mailed: the receipt was true). */
  reversalsObsoletedByRecovery: number;
  /** `kind:state:reason` -> count. */
  byKindState: Record<string, number>;
  baselineByKind: Record<string, number>;
  sightings: number;
  unsightedRefunds: number;
  oldestDueAt: string | null;
  overdue1h: number;
  possiblySent: number;
  oldestPossiblySentAt: string | null;
  staffNotSent: number;
  staffWithheld: number;
  staffUncertain: number;
  requestsReleased: number;
  requestsNeverSent: number;
  /** Juan Q2: whether the ONE reply-to is configured in THIS deployment (env; never its value). */
  replyToConfigured: boolean;
}
export type RefundNoticeInventoryResult = { status: "ok"; inventory: RefundNoticeInventory } | { status: "not_installed" } | { status: "unavailable" };

const counts = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, n] of Object.entries(v)) if (typeof n === "number") out[k] = n;
  return out;
};

export function noticeInventoryFromRpc(raw: unknown, env: Record<string, string | undefined>): RefundNoticeInventory {
  const r = (raw ?? {}) as Record<string, unknown>;
  const c = (r.control ?? {}) as Record<string, unknown>;
  return {
    installed: r.installed === true,
    noticesOn: c.notices_on === true,
    onSince: str(c.on_since),
    transitions: num(c.transitions),
    lastClaimAt: str(c.last_claim_at),
    lastPassEndedAt: str(c.last_pass_ended_at),
    lastPassCounts: c.last_pass_counts ? counts(c.last_pass_counts) : null,
    lastObserveAt: str(c.last_observe_at),
    lastObserveCounts: c.last_observe_counts ? counts(c.last_observe_counts) : null,
    offSettledCounts: counts(c.off_settled_counts),
    reversalsObsoletedByRecovery: num(r.reversals_obsoleted_by_recovery),
    byKindState: counts(r.by_kind_state),
    baselineByKind: counts(r.baseline_by_kind),
    sightings: num(r.sightings),
    unsightedRefunds: num(r.unsighted_refunds),
    oldestDueAt: str(r.oldest_due_at),
    overdue1h: num(r.overdue_1h),
    possiblySent: num(r.possibly_sent),
    oldestPossiblySentAt: str(r.oldest_possibly_sent_at),
    staffNotSent: num(r.staff_not_sent),
    staffWithheld: num(r.staff_withheld),
    staffUncertain: num(r.staff_uncertain),
    requestsReleased: num(r.requests_released),
    requestsNeverSent: num(r.requests_never_sent),
    replyToConfigured: refundReplyTo(env) !== null,
  };
}

export async function loadRefundNoticeInventory(env: Record<string, string | undefined>, sb: ServiceClient = getServiceRoleClient()): Promise<RefundNoticeInventoryResult> {
  const { data, error } = await sb.rpc("catering_refund_notice_inventory");
  if (error) return refundSchemaMissing(error) ? { status: "not_installed" } : { status: "unavailable" };
  return { status: "ok", inventory: noticeInventoryFromRpc(data, env) };
}
