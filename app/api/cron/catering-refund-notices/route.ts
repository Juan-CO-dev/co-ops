// Vercel every 15 minutes at :08 / :23 / :38 / :53 (catering refunds Part B2, plan section 2.7): the refund NOTICES
// pass (customer receipts and staff refund notices). Its OWN route and its OWN lease on 0362's control row; not in
// JOBS_REGISTRY, no watchSiblings, not claimCronRoute (cron_route_leases untouched).
//
// OFF unless CATERING_REFUNDS=1: then it answers `{ skipped: "refunds_off" }` before any service client, claim or
// heartbeat (OFF = main: main has no such route). With CATERING_REFUNDS=1 and CATERING_REFUNDS_OBSERVE unset it runs
// in MAINTENANCE: 0362's `_begin` claims, runs ONLY the dated ends (S3 / S6 / S7 / S8: no decision, no send, no read)
// and releases [BB7] [A3-9]. With both set it runs a full pass; 0362 itself refuses every decision and every send
// while notices are recorded OFF (the database row is the authority, read at every begin_io [Y1] [AA1]).
//
// Not claimed (`busy`, `notices_not_recorded`, `maintenance`, `install_drift`): `{ skipped: reason }`; `install_drift`
// also writes `cron.failure`. Schema missing (0362 not applied): 503 `notices_unavailable` + `cron.failure`. Any other
// failure: 500 + `cron.failure`. Otherwise one heartbeat (`metadata.job = 'catering-refund-notices'`), COUNTS ONLY,
// `cron.success` only when the pass end was stamped.
import { type NextRequest } from "next/server";
import { cronAuthStatus } from "@/lib/cron-auth";
import { jsonError, jsonOk } from "@/lib/api-helpers";
import { audit } from "@/lib/audit";
import { getServiceRoleClient } from "@/lib/supabase-server";
import { cateringRefundsObserveOn, cateringRefundsOn } from "@/lib/catering/refunds-shared";
import { NoticesUnavailableError, runRefundNotices, type NoticeCounts } from "@/lib/catering/refund-notices";

export const runtime = "nodejs";
export const maxDuration = 120;

/** The worker's whole budget: the route's 120 s less a 20 s reserve for the pass-end stamp and the heartbeat. */
const NOTICES_BUDGET_MS = 100_000;
const JOB = "catering-refund-notices";

function heartbeat(c: NoticeCounts) {
  return {
    job: JOB, leased: c.leased, decided: c.decided, moved: c.moved, admitted: c.admitted, accepted: c.accepted, refused: c.refused,
    conflict: c.conflict, uncertain: c.uncertain, no_call: c.noCall, rerender: c.rerender, read_incomplete: c.readIncomplete,
    skipped_for_time: c.skippedForTime, not_configured: c.notConfigured, claim_lost: c.claimLost, notices_off: c.notices_off,
    settled: c.settled, pass_end_stamped: c.passEndStamped, row_errors: c.rowErrors, read_threw: c.readThrew, no_amount: c.noAmount,
  };
}

const failure = (error: string, extra: Record<string, unknown> = {}) => audit({
  actorId: null, actorRole: null, action: "cron.failure", resourceTable: "cron", resourceId: null,
  metadata: { job: JOB, error, ...extra }, ipAddress: null, userAgent: null,
});

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  const auth = cronAuthStatus(req.headers);
  if (auth) return jsonError(auth, auth === 503 ? "cron_disabled" : "unauthorized");
  if (!cateringRefundsOn(process.env)) return jsonOk({ skipped: "refunds_off" });
  const maintenance = !cateringRefundsObserveOn(process.env);
  let counts: NoticeCounts;
  try {
    counts = await runRefundNotices(getServiceRoleClient(), { deadlineMs: startedAt + NOTICES_BUDGET_MS, env: process.env, maintenance });
  } catch (e) {
    if (e instanceof NoticesUnavailableError) {
      await failure("notices_unavailable");
      return jsonError(503, "notices_unavailable");
    }
    await failure("notices_failed");
    return jsonError(500, "notices_failed");
  }
  if (!counts.claimed) {
    if (counts.reason === "install_drift") await failure("install_drift");
    return jsonOk({ skipped: counts.reason ?? "not_claimed", settled: counts.settled });
  }
  const metadata = heartbeat(counts);
  if (!counts.passEndStamped) {
    await audit({ actorId: null, actorRole: null, action: "cron.failure", resourceTable: "cron", resourceId: null,
      metadata: { ...metadata, error: "pass_end_not_stamped" }, ipAddress: null, userAgent: null });
    return jsonOk({ ok: false, error: "pass_end_not_stamped", counts: metadata });
  }
  if (counts.rowErrors > 0) {
    // [FX-10] the pass went on past a row that threw and ended normally; it is still reported, never read as a success
    await audit({ actorId: null, actorRole: null, action: "cron.failure", resourceTable: "cron", resourceId: null,
      metadata: { ...metadata, error: "row_errors" }, ipAddress: null, userAgent: null });
    return jsonOk({ ok: false, error: "row_errors", counts: metadata });
  }
  await audit({ actorId: null, actorRole: null, action: "cron.success", resourceTable: "cron", resourceId: null, metadata, ipAddress: null, userAgent: null });
  return jsonOk({ ok: true, counts: metadata });
}
