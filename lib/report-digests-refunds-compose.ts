import { formatCents, formatDateLabelWithYear } from "@/lib/i18n/format";
import { serverT } from "@/lib/i18n/server";
import type { Language, TranslationKey } from "@/lib/i18n/types";
import type { DigestLine } from "@/lib/report-digests-compose";
import { plural } from "@/lib/report-digests-v2-compose";

const FAILED_OR_CANCELED = ["failed", "failed_same_order_success", "canceled", "canceled_same_order_success"] as const;
const DATED_STATUSES = [
  ...FAILED_OR_CANCELED,
  "requires_action",
  "pending",
  "check_current_status",
  "first_observed_success",
  "recovered",
  "mirror_discovery_succeeded",
  "mirror_discovery",
] as const;
const DATED_NOTICES = [
  "baseline_receipt",
  "baseline_receipt_coverage",
  "withheld_receipt",
  "obsolete_reversal_recovered",
  "notice_timeout",
  "changed_address",
  "payer_mismatch",
  "unknown_delivery",
  "missing_staff_coverage",
  "staff_send_failed",
  "staff_suppressed",
] as const;
const COVERAGE_ISSUES = ["attribution_unproven", "void_checkout_coverage"] as const;
const CURRENT_WORK = [
  "current_requires_action",
  "current_pending",
  "current_status_unknown",
  "late_after_release",
  "possible_duplicate",
  "reserved_not_sent",
  "verification_unresolved",
  "delivery_owed_unoffered",
  "delivery_owed_offered",
  "possibly_sent",
  "recovery_owed",
] as const;
const INFORMATIONAL_KINDS: ReadonlySet<CateringRefundIssueKind> = new Set([
  "pending", "current_pending", "first_observed_success", "recovered", "mirror_discovery_succeeded", "mirror_discovery",
  "baseline_receipt", "baseline_receipt_coverage", "obsolete_reversal_recovered", "void_checkout_coverage",
]);

/** The closed group vocabulary and presentation order, independent of RPC row order. */
export const CATERING_REFUND_ISSUE_KINDS = [...COVERAGE_ISSUES, ...DATED_STATUSES, ...DATED_NOTICES, ...CURRENT_WORK] as const;
export type CateringRefundIssueKind = (typeof CATERING_REFUND_ISSUE_KINDS)[number];

const PANEL_ACTIONS: Partial<Record<CateringRefundIssueKind, TranslationKey>> = {
  failed: "digest.catering.refund.check_failed",
  canceled: "digest.catering.refund.check_failed",
  failed_same_order_success: "digest.catering.refund.verify_order",
  canceled_same_order_success: "digest.catering.refund.verify_order",
  requires_action: "digest.catering.refund.check_before_acting",
  current_requires_action: "digest.catering.refund.check_before_acting",
  mirror_discovery: "digest.catering.refund.check_before_acting",
  check_current_status: "digest.catering.refund.check_before_reimbursing",
  current_status_unknown: "digest.catering.refund.check_before_reimbursing",
  late_after_release: "digest.catering.refund.check_for_duplicates",
  possible_duplicate: "digest.catering.refund.check_before_refunding_again",
  attribution_unproven: "digest.catering.refund.confirm_shop",
  reserved_not_sent: "digest.catering.refund.check_before_resubmitting",
  verification_unresolved: "digest.catering.refund.check_before_paying",
};

export interface CateringRefundIssueFact {
  kind: CateringRefundIssueKind;
  count: number;
  /** The earlier observed-success ET day when known and shared by the whole group. */
  earlierSuccessDay?: string | null;
}

export interface CateringRefundShopFact {
  locationId: string | null;
  chargeEventCount: number;
  chargeEventCents: number;
  approximateDateCount: number;
  issues: readonly CateringRefundIssueFact[];
}

export interface CateringRefundCoverage {
  observation: "active" | "paused" | "limited";
  noticesOn: boolean;
}

export type CateringRefundDigest =
  | { kind: "unavailable"; panelAvailable: boolean }
  | { kind: "live"; shops: readonly CateringRefundShopFact[]; coverage: CateringRefundCoverage; panelAvailable: boolean };

export function cateringRefundUnavailableLine(language: Language, panelAvailable: boolean): DigestLine {
  return {
    label: serverT(language, "digest.catering.refund.label"),
    text: serverT(language, panelAvailable ? "digest.catering.refund.unavailable_panel" : "digest.catering.refund.unavailable_issuer"),
    tone: "info",
    unknown: true,
    href: null,
  };
}

export function cateringRefundLines(
  shop: CateringRefundShopFact,
  language: Language,
  href: string | null,
  coverage: CateringRefundCoverage,
  panelAvailable: boolean,
): DigestLine[] {
  const t = (key: TranslationKey, params?: Record<string, string | number>) => serverT(language, key, params);
  const lines: DigestLine[] = [];
  const coverageLabel = t("digest.catering.refund.coverage_label");
  const hasReportedFigure = shop.chargeEventCount > 0;
  if (hasReportedFigure) {
    const amount = plural(t, shop.chargeEventCount, "digest.catering.refund.reported_one", "digest.catering.refund.reported_other", {
      money: formatCents(shop.chargeEventCents, language),
    });
    const dateNote = shop.approximateDateCount > 0
      ? plural(t, shop.approximateDateCount, "digest.catering.refund.approximate_one", "digest.catering.refund.approximate_other")
      : null;
    lines.push({
      label: t("digest.catering.refund.money_label"),
      tone: "info",
      href,
      text: dateNote ? `${amount} ${dateNote}` : amount,
    });
  }

  if (shop.chargeEventCents > 0 && coverage.observation !== "active") {
    lines.push({ label: coverageLabel, tone: "info", unknown: true, href, text: t(`digest.catering.refund.observation_${coverage.observation}`) });
  }
  if (shop.chargeEventCents > 0 && !coverage.noticesOn) {
    lines.push({ label: coverageLabel, tone: "info", unknown: true, href, text: t("digest.catering.refund.notices_paused") });
  }

  const issues = new Map(shop.issues.map((issue) => [issue.kind, issue]));
  const groups = [
    { kinds: COVERAGE_ISSUES, label: coverageLabel },
    { kinds: DATED_STATUSES, label: t("digest.catering.refund.observed_label") },
    { kinds: DATED_NOTICES, label: t("digest.catering.refund.notice_label") },
    { kinds: CURRENT_WORK, label: t("digest.catering.refund.check_label") },
  ];
  for (const { kinds, label } of groups) {
    for (const kind of kinds) {
      const issue = issues.get(kind);
      if (!issue || issue.count <= 0) continue;
      const summaryKind = !hasReportedFigure && (kind === "first_observed_success" || kind === "recovered" || kind === "mirror_discovery_succeeded")
        ? (`${kind}_no_figure` as const)
        : kind;
      const text = plural(t, issue.count, `digest.catering.refund.${summaryKind}_one`, `digest.catering.refund.${summaryKind}_other`);
      const panelAction = PANEL_ACTIONS[kind];
      const panelOffAction = kind === "reserved_not_sent" || kind === "verification_unresolved"
        ? "digest.catering.refund.check_requests_with_stripe"
        : "digest.catering.refund.check_with_issuer";
      const action = panelAction ? " " + t(panelAvailable ? panelAction : panelOffAction) : "";
      const earlier = issue.earlierSuccessDay
        ? ` ${plural(t, issue.count, "digest.catering.refund.earlier_success_day_one", "digest.catering.refund.earlier_success_day_other", {
          date: formatDateLabelWithYear(issue.earlierSuccessDay, language),
        })}`
        : "";
      lines.push({ label, tone: INFORMATIONAL_KINDS.has(kind) ? "info" : "issue", href, text: text + action + earlier });
    }
    if (hasReportedFigure && kinds === DATED_STATUSES && FAILED_OR_CANCELED.some((kind) => (issues.get(kind)?.count ?? 0) > 0)) {
      lines.push({ label, tone: "info", href, text: t("digest.catering.refund.failure_money_caveat") });
    }
  }
  return lines;
}
