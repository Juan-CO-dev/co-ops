/**
 * Report digests — the PURE composers (zero I/O). Facts in, lines + email out. Every visible
 * string goes through serverT in the RECIPIENT's language; every line carries a deep link into the
 * app (links never grant access: the app still asks for a sign-in).
 *
 * Juan, 2026-10-07: "a summary and then a link to each report saying things like all good, no
 * issues, or listing the issues for them to drill down into." Catering: "yesterday's summary and
 * today's outlook". Silence never means all good — every empty state is an explicit line.
 */
import type { ReportListItem, ReportTypeKey } from "@/lib/reports-hub";
import { reportIsFinalized } from "@/lib/report-summary";
import type { TaskType } from "@/lib/assignments-shared";
import { serverT } from "@/lib/i18n/server";
import { formatCents, formatDateLabel } from "@/lib/i18n/format";
import type { Language, TranslationKey } from "@/lib/i18n/types";
import { escapeHtml, renderEmailLayout } from "@/lib/email-templates/_layout";
import { TENANT_NAME } from "@/lib/tenant";
import { LEAD_SOURCES } from "@/lib/catering/intake-shared";
import { timeWindowLabel, timeWindowMinutes } from "@/lib/midshift-shared";
import type { ShopV2Facts } from "@/lib/report-digests-v2-shared";
import { allShopsSection, composeV2Sections, plural } from "@/lib/report-digests-v2-compose";
import type { Loaded } from "@/lib/report-digests-v2-shared";
import type { CateringReadiness, PaymentState, StaffRoster, ToastCrossCheck } from "@/lib/report-digests-catering-shared";
import type { NotInToastOrder } from "@/lib/catering/not-in-toast-shared";
import { toastRingLines } from "@/lib/report-digests-toast-shared";
import type { ShopSchedule } from "@/lib/report-digests-schedule-shared";
import type { LaborMoneyStore } from "@/lib/report-digests-labor-shared";
import { scheduleDays, scheduleNotAvailableLine, staffScheduledLine } from "@/lib/report-digests-staffing-compose";
import { cateringRefundLines, cateringRefundUnavailableLine, type CateringRefundDigest } from "@/lib/report-digests-refunds-compose";
import { digestLink, type DigestTarget, type LinkCtx, type LinkViewer } from "@/lib/report-digests-links";
import { digestCan, type DigestAccess, type DigestCapability } from "@/lib/report-digests-access-shared";
import { digestCounts, finishedIntro, finishIntro, finishSections, LINE_ITEMS_MAX, type SectionDraft } from "@/lib/report-digests-layout-shared";
import { CATERING_RAN_STAGES, CATERING_UPCOMING_STAGES, PIPELINE_NO_SHOP } from "@/lib/catering/pipeline-shared";

/**
 * `attention` = a TO-DO: something a person must act on today (an order to ring into Toast, a late order,
 * someone still on the clock or on a station). Not an issue (`!`): it counts toward the section's "N to do".
 */
export type DigestTone = "ok" | "issue" | "info" | "attention";
/**
 * One digest line. `href` = the exact screen it summarizes, for THIS recipient (lib/report-digests-links.ts);
 * null = the recipient cannot open any screen for it, so the label is not a link. `items` (optional) splits
 * the text into separately linked parts (one link per shop whose closing is not finalized).
 */
export interface DigestLine {
  label: string; text: string; tone: DigestTone; href: string | null; items?: Array<{ text: string; href: string | null }>;
  /**
   * The data capability this line needs (lib/report-digests-access-shared.ts). A recipient without it never
   * gets the line: it is CUT before anything is counted (finishSection). Absent = everyone the digest goes to.
   */
  needs?: DigestCapability;
  /**
   * The line says something could NOT be known (a failed read, a missing source, "not assessed", "could not be
   * checked"). It counts toward the section's `?` status (before the cap), sorts right after the issues, and
   * keeps a section from ever reading "All good".
   */
  unknown?: boolean;
}
/** A finished section's status: computed AFTER the recipient cut and BEFORE any truncation. */
export interface DigestSectionStatus { tone: "ok" | "issue" | "unknown" | "todo"; text: string; issues: number; unknowns: number; todos: number }
/**
 * A section; `href` = the screen the WHOLE section summarizes (its "Open this in the app" link). `live` = that
 * screen shows the CURRENT day, not the digest's (lib/report-digests-links.ts isLiveTarget): the link says so.
 * `status` is set by finishSection (lib/report-digests-layout-shared.ts); a section with no allowed line does
 * not exist.
 */
export interface DigestSection { title: string; lines: DigestLine[]; href?: string | null; live?: boolean; status?: DigestSectionStatus }
export interface ComposedEmail { subject: string; html: string; text: string }

// ── Shop (GM / unified) ─────────────────────────────────────────────────────────────────────

export interface ShopDayFacts {
  location: { id: string; name: string };
  day: string;
  /** listReports for the shop and day (system viewer, so cash is included). */
  reports: ReportListItem[];
  receiving: { deliveries: number; discrepant: number; missingReceipt: number };
  tosses: number;
  storeRunsPending: number;
  /** Active report_assignments for the day. */
  tasks: TaskType[];
  /**
   * The PM report's findings (its employee evaluations — the list loader carries NO PM signals, its
   * gradient tally is detail-only). null = not loaded → the line says "not assessed", never "All good".
   */
  pmFindings: { evaluations: number; needsWork: number } | null;
  /**
   * Digest v2 (the management summary, GO 2026-10-08). Optional so a fact set without it (the
   * engine's own fixtures, a v2 load that never ran) renders the v1 layout unchanged.
   */
  v2?: ShopV2Facts;
}

export const SHOP_REPORT_FAMILIES: readonly ReportTypeKey[] = ["opening", "am_prep", "mid_day", "closing", "cash", "pm", "maintenance"];

/** Assigned tasks that have a report to prove them done. receiving is proven by a delivery. */
const TASK_REPORT: Partial<Record<TaskType, ReportTypeKey>> = {
  am_prep: "am_prep", mid_day_prep: "mid_day", cash_report: "cash", opening_report: "opening", pm_report: "pm",
};

type Tr = (key: TranslationKey, params?: Record<string, string | number>) => string;

/** The PM report's line (Operations in v1; People in v2). */
function pmLine(f: ShopDayFacts, t: Tr, ctx: LinkCtx): DigestLine {
  const label = t("reports.type.pm");
  const listTarget: DigestTarget = { to: "reports_list", location: f.location.id, day: f.day, type: "pm" };
  const listHref = digestLink(ctx, listTarget);
  const items = f.reports.filter((r) => r.type === "pm");
  const item = items.find(reportIsFinalized) ?? items[0];
  if (!item) return { label, text: t("digest.line.not_submitted"), tone: "issue", href: listHref };
  const itemHref = items.length === 1 ? digestLink(ctx, { to: "report", type: "pm", id: item.id, location: f.location.id, day: f.day }, listTarget) : listHref;
  if (!reportIsFinalized(item)) return { label, text: t("digest.line.not_finalized"), tone: "issue", href: itemHref };
  const pm = f.pmFindings;
  return pm === null ? { label, text: t("digest.pm.not_assessed"), tone: "info", href: itemHref, unknown: true }
    : pm.needsWork > 0 ? { label, text: plural(t, pm.needsWork, "digest.pm.needs_work_one", "digest.pm.needs_work_other", { evals: pm.evaluations }), tone: "issue", href: itemHref }
      : pm.evaluations === 0 ? { label, text: t("digest.pm.no_evals"), tone: "info", href: itemHref }
        : { label, text: plural(t, pm.evaluations, "digest.pm.all_good_one", "digest.pm.all_good_other"), tone: "ok", href: itemHref };
}

/**
 * The report-family lines (Operations). `v2Layout` moves PM to People and leaves receiving,
 * tosses and store runs to their own v2 sections, and adds WHO confirmed each report and LATE
 * (the system finalized it). Juan's rulings 10-08: AM prep counts ONLY skipped items as issues
 * (under/over par is a neutral line); cash flags ANY over/short.
 */
export function composeShopLines(f: ShopDayFacts, language: Language, baseUrl: string, opts: { v2Layout?: boolean; viewer?: LinkViewer | null } = {}): DigestLine[] {
  const t: Tr = (key, params) => serverT(language, key, params);
  const ctx: LinkCtx = { baseUrl, viewer: opts.viewer };
  const loc = f.location.id;
  const lines: DigestLine[] = [];
  for (const type of SHOP_REPORT_FAMILIES) {
    if (type === "pm") {
      if (!opts.v2Layout) lines.push(pmLine(f, t, ctx));
      continue;
    }
    const label = t(`reports.type.${type}` as TranslationKey);
    const listTarget: DigestTarget = { to: "reports_list", location: loc, day: f.day, type };
    const listHref = digestLink(ctx, listTarget);
    const items = f.reports.filter((r) => r.type === type);
    const item = items.find(reportIsFinalized) ?? items[0];
    if (!item) {
      lines.push(type === "maintenance"
        ? { label, text: t("digest.line.none_logged"), tone: "info", href: listHref }
        : { label, text: t("digest.line.not_submitted"), tone: "issue", href: listHref });
      continue;
    }
    const itemHref = items.length === 1 ? digestLink(ctx, { to: "report", type, id: item.id, location: loc, day: f.day }, listTarget) : listHref;
    if (type !== "maintenance" && !reportIsFinalized(item)) {
      lines.push({ label, text: t("digest.line.not_finalized"), tone: "issue", href: itemHref });
      continue;
    }
    const who = opts.v2Layout && item.submitterName ? t("digest.v2.ops.by", { name: item.submitterName }) : null;
    const lateNote = opts.v2Layout && item.status === "auto_finalized" ? t("digest.v2.ops.auto_finalized") : null;
    // "All good" needs evidence: an item whose signals were never computed is not assessed.
    const assessed = items.every((r) => r.signalSummary !== undefined);
    const detail: string[] = [];
    const info: string[] = [];
    let n = 0;
    let filter: string | null = null;
    const sum = (k: "underPar" | "overPar" | "skipped" | "notStarted" | "tempFlags") => items.reduce((acc, r) => acc + (r.signalSummary?.[k] ?? 0), 0);
    const add = (count: number, one: TranslationKey, other: TranslationKey, sf: string, asIssue = true) => {
      if (count <= 0) return;
      if (!asIssue) { info.push(plural(t, count, one, other)); return; }
      n += count; detail.push(plural(t, count, one, other)); filter ??= sf;
    };
    // AM prep (Juan 10-08): under/over par is information; only a SKIPPED item is an issue.
    const parIsIssue = type !== "am_prep";
    add(sum("underPar"), "digest.signal.under_par_one", "digest.signal.under_par_other", "sf_underPar", parIsIssue);
    add(sum("overPar"), "digest.signal.over_par_one", "digest.signal.over_par_other", "sf_overPar", parIsIssue);
    add(sum("skipped"), "digest.signal.skipped_one", "digest.signal.skipped_other", "sf_skipped");
    // A report nobody started is an issue, never "All good" (its skipped count is 0 by design).
    add(sum("notStarted"), "digest.signal.not_started_one", "digest.signal.not_started_other", "sf_notStarted");
    add(sum("tempFlags"), "digest.signal.temp_flags_one", "digest.signal.temp_flags_other", "sf_tempFlag");
    for (const r of items) {
      const cents = r.signalSummary?.cashOverShortCents ?? 0;
      if (cents === 0) continue;
      n += 1;
      detail.push(t(cents > 0 ? "digest.signal.cash_over" : "digest.signal.cash_short", { amount: formatCents(Math.abs(cents), language) }));
      filter ??= cents > 0 ? "sf_cashOver" : "sf_cashShort";
    }
    const tail = (text: string) => [lateNote, text, info.length > 0 ? info.join(", ") : null, who].filter((x): x is string => !!x).join(" · ");
    if (n === 0) {
      // Not assessed is UNKNOWN; when it is also late (lateNote) it is genuinely both: issue AND unknown.
      lines.push(!assessed ? { label, text: tail(t("digest.line.not_assessed")), tone: lateNote ? "issue" : "info", href: itemHref, unknown: true }
        : { label, text: tail(t("digest.line.all_good")), tone: lateNote ? "issue" : info.length > 0 ? "info" : "ok", href: itemHref });
    } else lines.push({
      label, text: tail(plural(t, n, "digest.line.issues_one", "digest.line.issues_other", { detail: detail.join(", ") })), tone: "issue",
      href: items.length === 1 ? itemHref : digestLink(ctx, { ...listTarget, filter: filter ?? "sf_underPar" }),
    });
  }

  const receivingHref = digestLink(ctx, { to: "receiving", location: loc, anchor: "recent" });
  const rec = f.receiving;
  if (!opts.v2Layout) {
    const recIssues = [
      rec.discrepant > 0 ? plural(t, rec.discrepant, "digest.receiving.discrepant_one", "digest.receiving.discrepant_other") : null,
      rec.missingReceipt > 0 ? plural(t, rec.missingReceipt, "digest.receiving.no_receipt_one", "digest.receiving.no_receipt_other") : null,
    ].filter((x): x is string => x !== null);
    lines.push({
      label: t("digest.family.receiving"), href: receivingHref,
      ...(rec.deliveries === 0 ? { text: t("digest.receiving.none"), tone: "info" as const }
        : recIssues.length > 0 ? { text: recIssues.join(", "), tone: "issue" as const }
          : { text: plural(t, rec.deliveries, "digest.receiving.ok_one", "digest.receiving.ok_other"), tone: "ok" as const }),
    });
    lines.push({
      label: t("digest.family.tosses"), href: digestLink(ctx, { to: "counts", location: loc }),
      ...(f.tosses > 0 ? { text: plural(t, f.tosses, "digest.tosses.some_one", "digest.tosses.some_other"), tone: "issue" as const } : { text: t("digest.tosses.none"), tone: "ok" as const }),
    });
    lines.push({
      label: t("digest.family.store_runs"), href: receivingHref,
      ...(f.storeRunsPending > 0 ? { text: plural(t, f.storeRunsPending, "digest.store_runs.some_one", "digest.store_runs.some_other"), tone: "issue" as const } : { text: t("digest.store_runs.none"), tone: "ok" as const }),
    });
  }

  // Three states (Astra P2): DONE only with evidence (a finalized report of that family, or a
  // recorded delivery for receiving); NOT DONE when the report that proves it is missing or open;
  // UNVERIFIED when nothing in the day's data can prove it either way (counts, ordering, a
  // receiving task on a day with no delivery). "All done" requires evidence for EVERY task.
  const done: TaskType[] = [];
  const notDone: TaskType[] = [];
  const unverified: TaskType[] = [];
  for (const task of f.tasks) {
    if (task === "receiving") { (rec.deliveries > 0 ? done : unverified).push(task); continue; }
    const type = TASK_REPORT[task];
    if (!type) { unverified.push(task); continue; }
    (f.reports.some((r) => r.type === type && reportIsFinalized(r)) ? done : notDone).push(task);
  }
  const names = (list: TaskType[]) => list.map((x) => t(`assignments.task.${x}` as TranslationKey)).join(", ");
  const parts = [
    notDone.length > 0 ? plural(t, notDone.length, "digest.tasks.not_done_one", "digest.tasks.not_done_other", { tasks: names(notDone) }) : null,
    unverified.length > 0 ? plural(t, unverified.length, "digest.tasks.unverified_one", "digest.tasks.unverified_other", { tasks: names(unverified) }) : null,
    done.length > 0 && (notDone.length > 0 || unverified.length > 0) ? plural(t, done.length, "digest.tasks.done_some_one", "digest.tasks.done_some_other") : null,
  ].filter((x): x is string => x !== null);
  lines.push({
    label: t("digest.family.tasks"), href: digestLink(ctx, { to: "reports_hub", location: loc, day: f.day }),
    ...(f.tasks.length === 0 ? { text: t("digest.tasks.none"), tone: "info" as const }
      : parts.length === 0 ? { text: plural(t, done.length, "digest.tasks.all_done_one", "digest.tasks.all_done_other"), tone: "ok" as const }
        // Unverified = nothing in the day's data could check it: UNKNOWN (with or without a not-done issue).
        : { text: parts.join("; "), tone: notDone.length > 0 ? "issue" as const : "info" as const, ...(unverified.length > 0 ? { unknown: true } : {}) }),
  });
  return lines;
}

export function countIssues(lines: readonly DigestLine[]): number {
  return lines.filter((l) => l.tone === "issue").length;
}

export interface Envelope {
  language: Language;
  baseUrl: string;
  /**
   * Who the digest is composed FOR (their real role, level and memberships): every deep link is
   * chosen so this person can open it (lib/report-digests-links.ts). The engine always sets it; an
   * unresolvable recipient gets NO_ACCESS_VIEWER (no gated links). Absent = unscoped (fixtures).
   */
  viewer?: LinkViewer | null;
  /**
   * Who the digest is composed FOR, for its DATA gates (lib/report-digests-access-shared.ts). The engine
   * always sets it from the recipient's viewer. Absent or null = NO gated data (fail closed): unlike
   * `viewer`, there is no "unscoped" reading. A fixture that wants gated lines passes an explicit access.
   */
  access?: DigestAccess | null;
  /**
   * The run's SEALED labor-money facts (digests round 3, PR 4; lib/report-digests-labor-shared.ts), read-only, looked
   * up by shop and day. Set by the engine only in a labor-money run (the switch on). Absent or null = NOT a
   * labor-money run: no labor-money line is composed at all. It is never written onto the memoized shop facts.
   */
  laborMoney?: LaborMoneyStore | null;
  /** Set in preview mode: who this digest was composed for. */
  previewFor?: { name: string; email: string | null } | null;
}

/**
 * One shop's sections: the v2 management layout when its facts carry v2, else the v1 single
 * section. `prefix` puts the shop name in front of every v2 title (the unified digest). Every section is
 * FINISHED for the recipient (cut → count → cap, lib/report-digests-layout-shared.ts) against this shop and
 * day; `access` absent or null = no gated line (fail closed). `laborMoney` = the run's sealed labor-money store (PR 4;
 * the v2 Labor section only): absent or null = no labor-money line at all. The catering digest never gets it.
 */
export function composeShopSections(f: ShopDayFacts, language: Language, baseUrl: string, prefix: boolean, viewer?: LinkViewer | null, access?: DigestAccess | null,
  laborMoney?: LaborMoneyStore | null): DigestSection[] {
  const ctx: LinkCtx = { baseUrl, viewer };
  const t: Tr = (key, params) => serverT(language, key, params);
  if (!f.v2) {
    const can = (cap: DigestCapability) => digestCan(access, cap, { locationId: f.location.id, day: f.day });
    return finishSections([{ title: f.location.name, lines: composeShopLines(f, language, baseUrl, { viewer }), href: digestLink(ctx, { to: "reports_hub", location: f.location.id, day: f.day }) }], { t, can });
  }
  const reportHref = (type: ReportTypeKey) => shopReportHref(f, type, ctx);
  const finalizedBy = (type: ReportTypeKey) => f.reports.find((r) => r.type === type && reportIsFinalized(r))?.submitterName ?? null;
  return composeV2Sections({
    shopName: f.location.name, locationId: f.location.id, day: f.day, v: f.v2, prefix,
    extras: {
      operations: composeShopLines(f, language, baseUrl, { v2Layout: true, viewer }),
      pmLine: pmLine(f, t, ctx),
      pendingItems: f.storeRunsPending,
      who: { openedBy: finalizedBy("opening"), closedBy: finalizedBy("closing"), openingHref: reportHref("opening"), closingHref: reportHref("closing") },
    },
  }, language, baseUrl, viewer, access, laborMoney);
}

/** A report family's link for the day: its one report, else the family's list for the day. */
function shopReportHref(f: ShopDayFacts, type: ReportTypeKey, ctx: LinkCtx): string | null {
  const items = f.reports.filter((r) => r.type === type);
  const item = items.find(reportIsFinalized) ?? items[0];
  const list: DigestTarget = { to: "reports_list", location: f.location.id, day: f.day, type };
  return items.length === 1 && item ? digestLink(ctx, { to: "report", type, id: item.id, location: f.location.id, day: f.day }, list) : digestLink(ctx, list);
}

/**
 * The inbox preheader, chosen issues → unknowns → to-dos → all good from the FINISHED sections and the
 * FINISHED intro (counts taken after the recipient cut, before truncation). An unknown-only or a to-do-only
 * digest never says "All good".
 */
export function digestPreheader(t: Tr, sections: readonly DigestSection[], intro: readonly DigestLine[], ok: string): string {
  const { issues, unknowns, todos } = digestCounts(sections, intro);
  if (issues > 0) return plural(t, issues, "digest.shop.preheader_issues_one", "digest.shop.preheader_issues_other");
  if (unknowns > 0) return plural(t, unknowns, "digest.shop.preheader_unknown_one", "digest.shop.preheader_unknown_other");
  if (todos > 0) return plural(t, todos, "digest.shop.preheader_todo_one", "digest.shop.preheader_todo_other");
  return ok;
}

export function renderShopDigest(f: ShopDayFacts, env: Envelope): ComposedEmail {
  const t: Tr = (key, params) => serverT(env.language, key, params);
  const sections = composeShopSections(f, env.language, env.baseUrl, false, env.viewer, env.access, env.laborMoney);
  const date = formatDateLabel(f.day, env.language);
  return renderDigest(env, {
    subject: t("digest.shop.subject", { shop: f.location.name, date }),
    heading: t("digest.shop.heading", { shop: f.location.name, date }),
    preheader: digestPreheader(t, sections, [], t("digest.shop.preheader_ok", { shop: f.location.name })),
    intro: [],
    sections,
    cta: { label: t("digest.cta.open_reports"), url: digestLink({ baseUrl: env.baseUrl, viewer: env.viewer }, { to: "reports_hub", location: f.location.id, day: f.day }) },
  });
}

export function renderUnifiedDigest(args: {
  day: string; shops: ShopDayFacts[]; notFinalized: Array<{ id: string; name: string }>;
}, env: Envelope): ComposedEmail {
  const t: Tr = (key, params) => serverT(env.language, key, params);
  const date = formatDateLabel(args.day, env.language);
  const ctx: LinkCtx = { baseUrl: env.baseUrl, viewer: env.viewer };
  const v2 = args.shops.some((f) => f.v2);
  const all = v2 ? allShopsSection(args.shops, env.language, env.baseUrl, args.day, env.viewer, env.access) : null;
  const sections = [
    ...(all ? [all] : []),
    ...args.shops.flatMap((f) => composeShopSections(f, env.language, env.baseUrl, true, env.viewer, env.access, env.laborMoney)),
  ];
  const allHub = digestLink(ctx, { to: "reports_hub", location: "all", day: args.day });
  // Polish item 1: the label is said ONCE ("Closing not finalized: Capitol Hill, P Street") — and each
  // shop name links to THAT shop's closing for the day (its report, else the day's closing list).
  const closingHref = (shop: { id: string }) => {
    const facts = args.shops.find((f) => f.location.id === shop.id);
    return facts ? shopReportHref(facts, "closing", ctx) : digestLink(ctx, { to: "reports_list", location: shop.id, day: args.day, type: "closing" });
  };
  const composedIntro: DigestLine[] = [args.notFinalized.length === 0
    ? { label: t("reports.type.closing"), text: t("digest.unified.all_finalized"), tone: "ok", href: allHub }
    : {
      label: t("digest.unified.not_finalized_label"), text: args.notFinalized.map((s) => s.name).join(", "), tone: "issue", href: allHub,
      items: args.notFinalized.map((s) => ({ text: s.name, href: closingHref(s) })),
    }];
  // The intro goes through the same cut as every line (every shop, the business day), then is counted.
  // The "closing not finalized" line counts as one issue, as before.
  const intro = finishIntro(composedIntro, { can: (cap) => digestCan(env.access, cap, { locationId: "all", day: args.day }) });
  return renderDigest(env, {
    subject: t("digest.unified.subject", { date }),
    heading: t("digest.unified.heading", { date }),
    preheader: digestPreheader(t, sections, intro, t("digest.unified.preheader_ok")),
    intro, sections,
    cta: { label: t("digest.cta.open_reports"), url: allHub },
  });
}

// ── Catering ────────────────────────────────────────────────────────────────────────────────

export interface CateringLeadFact {
  id: string; contactName: string; company: string | null;
  eventDate: string | null; timeWindow: string | null; headcount: number | null;
  stage: string; leadSource: string | null; locationId: string | null;
  /** ET calendar day the lead was created. */
  createdDay: string;
  followUpDate: string | null; externalRef: string | null;
  /** Delivery address set, or the accepted quote says delivery. */
  isDelivery: boolean;
  /** 0195 rule: the live accepted quote's total, else estimated_revenue_cents, else 0. */
  valueCents: number;
  /** Sum of catering_payments due on the live accepted quote. */
  dueCents: number;
  /** The W4a prep-demand ledger for the event (reserved|consumed), aggregated per need date + ref +
   *  portion with quantities and units; null = no ledger rows. */
  prep: PrepLoadLine[] | null;
  /** Machine-line special instructions (Toast / ezCater), never a human's free notes. */
  instructions?: string[];
  /** Payment status of the order (platform-paid, paid, due, none). */
  payment?: PaymentState;
  /** Shown ONLY to the catering manager and level 8+ (scope.showAddresses). */
  deliveryAddress?: string | null;
}
export interface PrepLoadLine {
  needDate: string;
  name: string;
  nameEs: string | null;
  qty: number;
  /** The item's par unit for an item ref (e.g. "qt"); null for a sub or a choice slot. */
  unit: string | null;
  portion: "quarter" | "half" | "whole" | null;
}

export interface CateringFacts {
  toRingInToast?: NotInToastOrder[];
  toastCrossCheck?: ToastCrossCheck;
  today: string;
  leads: CateringLeadFact[];
  /** Leads moved to lost during yesterday (ET), from catering_pipeline_events. */
  lostYesterdayIds: string[];
  quotesSentYesterday: Array<{ id: string; locationId: string; totalCents: number }>;
  /** status sent, live, not expired. */
  openQuotes: Array<{ id: string; locationId: string }>;
  refundsYesterday: Array<{ locationId: string | null; amountCents: number }>;
  /** Present when the live refund source is selected, even when it could not be read. */
  refundDigest?: CateringRefundDigest;
  /** Today's inventory readiness per shop (W4b demand vs on-hand); absent = not loaded. */
  readiness?: Record<string, Loaded<CateringReadiness>>;
  /** Today's staff per shop (stations); absent = not loaded. */
  staff?: Record<string, Loaded<StaffRoster>>;
  /**
   * Each shop's PUBLISHED 7shifts schedule for today and tomorrow, by shop id (digests round 3, PR 2). Every line
   * built from it needs `published_staffing`. Absent, or a shop with no entry = not loaded: no staffing line.
   */
  schedule?: Record<string, Loaded<ShopSchedule>>;
}

/** Who may see what in the catering digest. */
export interface CateringScope {
  locations: Array<{ id: string; name: string }>;
  includeUnassigned: boolean;
  /** Delivery addresses: the catering manager and level 8+ only (GO addendum 10-08). */
  showAddresses?: boolean;
}

// The ONE definition of booked (lib/catering/pipeline-shared.ts), shared with the pipeline's day filter.
const UPCOMING = new Set<string>(CATERING_UPCOMING_STAGES);
const RAN = new Set<string>(CATERING_RAN_STAGES);
const OPEN = new Set(["inquiry", "quote_sent"]);
/** Orders a platform took and paid for (the scan / webhook tributaries). */
const PLATFORM = new Set(["ezcater", "toast_catering"]);

/**
 * Polish item 9: a platform order (ezCater / Toast catering, paid on the platform) whose date has
 * passed is moved to `completed` by the nightly rollover (completeElapsedCateringEvents, which
 * selects by stage, so scanned leads are covered). Until that run, the digest does not call it a
 * problem: money still splits by the REAL stage (0195), only the tone stops crying wolf.
 */
export function awaitingAutoComplete(l: Pick<CateringLeadFact, "leadSource" | "stage">): boolean {
  return !!l.leadSource && PLATFORM.has(l.leadSource) && UPCOMING.has(l.stage);
}

/**
 * Polish item 6: machine placeholder names never reach a manager as a name. "EZCater order
 * VPCTM5" → "ezCater #VPCTM5"; "Toast order <guid>" → "Toast order". A real name stays.
 */
export function cateringDisplayName(l: Pick<CateringLeadFact, "contactName" | "company" | "leadSource">): string {
  const ez = /^ezcater order\s+(\S+)$/i.exec(l.contactName.trim());
  const base = ez ? `ezCater #${ez[1]}`
    : /^toast order\s+\S+$/i.test(l.contactName.trim()) ? "Toast order"
      : l.contactName;
  return l.company ? `${base} (${l.company})` : base;
}

/** The order code a manager can find on the platform (polish item 4): never a raw UUID. */
export function cateringOrderCode(l: Pick<CateringLeadFact, "contactName" | "leadSource">): string | null {
  const ez = /^ezcater order\s+(\S+)$/i.exec(l.contactName.trim());
  return ez ? `#${ez[1]}` : null;
}

export interface CateringShopSummary {
  locationId: string | null;
  ran: number; guests: number | null; completedCents: number; confirmedCents: number;
  today: number; tomorrow: number;
}

/** The numbers (no strings) — what the tests pin for the summary and outlook math. */
export function summarizeCateringShop(f: CateringFacts, locationId: string | null): CateringShopSummary {
  const yesterday = addDay(f.today, -1);
  const tomorrow = addDay(f.today, 1);
  const leads = f.leads.filter((l) => l.locationId === locationId);
  const ran = leads.filter((l) => l.eventDate === yesterday && RAN.has(l.stage));
  const heads = ran.map((l) => l.headcount).filter((h): h is number => h !== null);
  return {
    locationId,
    ran: ran.length,
    guests: heads.length > 0 ? heads.reduce((a, b) => a + b, 0) : null,
    completedCents: ran.filter((l) => l.stage === "completed").reduce((a, l) => a + l.valueCents, 0),
    confirmedCents: ran.filter((l) => UPCOMING.has(l.stage)).reduce((a, l) => a + l.valueCents, 0),
    today: leads.filter((l) => l.eventDate === f.today && UPCOMING.has(l.stage)).length,
    tomorrow: leads.filter((l) => l.eventDate === tomorrow && UPCOMING.has(l.stage)).length,
  };
}

function addDay(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

export function composeCateringSections(
  f: CateringFacts,
  scope: CateringScope,
  language: Language,
  baseUrl: string,
  viewer?: LinkViewer | null,
  access?: DigestAccess | null,
): DigestSection[] {
  const t = (key: TranslationKey, params?: Record<string, string | number>) => serverT(language, key, params);
  const money = (c: number) => formatCents(c, language);
  const yesterday = addDay(f.today, -1);
  const tomorrow = addDay(f.today, 1);
  const ctx: LinkCtx = { baseUrl, viewer };
  const pipeline = digestLink(ctx, { to: "pipeline" });
  /** The board filtered to one shop's booked orders on one day (dated); the plain board when the shop is outside the reader's scope. */
  const bookedHref = (shopId: string | null, day: string) =>
    digestLink(ctx, { to: "pipeline", day, location: shopId ?? PIPELINE_NO_SHOP, view: "booked" }, { to: "pipeline" });
  const stagesHref = digestLink(ctx, { to: "pipeline", anchor: "stages" });
  const followUpsHref = digestLink(ctx, { to: "pipeline", anchor: "follow_ups" });
  // The lead's OWN card on the board, by id (the board opens it from #lead-<id>). Never a search by the
  // contact's name: no personal data in a URL. The lead's shop is in the gate: a recipient whose pipeline scope
  // does not hold it gets the plain board, as the section does (fix round 1, A2).
  const leadHref = (l: CateringLeadFact) => digestLink(ctx, { to: "pipeline", lead: l.id, leadShop: l.locationId }, { to: "pipeline" });
  const quotesHref = digestLink(ctx, { to: "quotes" });
  const refundHref = f.refundDigest?.kind === "live" && f.refundDigest.panelAvailable ? quotesHref : null;
  /** The day's catering slice of Sales for this shop (ezCater ↔ Toast, the pipeline split), else the board. */
  const salesCateringHref = (shopId: string | null, day: string) =>
    shopId === null ? pipeline : digestLink(ctx, { to: "sales_catering", location: shopId, day }, { to: "pipeline" });
  const who = (l: CateringLeadFact) => cateringDisplayName(l);
  const size = (l: CateringLeadFact) => l.headcount !== null ? plural(t, l.headcount, "digest.catering.size_one", "digest.catering.size_other") : t("digest.catering.size_unknown");
  // Polish item 3: one clock format for Toast "16:00", ezCater labels and ISO instants.
  const time = (l: CateringLeadFact) => timeWindowLabel(l.timeWindow?.trim() || null, language) ?? t("digest.catering.time_unknown");
  const source = (s: string | null) => t(`catering.intake.source.${s && (LEAD_SOURCES as readonly string[]).includes(s) ? s : "other"}` as TranslationKey);

  const refundShops = f.refundDigest?.kind === "live"
    ? new Map(f.refundDigest.shops.map((fact) => [fact.locationId, fact]))
    : null;
  const unassignedRefunds = refundShops?.get(null);
  const shops: Array<{ id: string | null; name: string }> = [
    ...scope.locations,
    ...(scope.includeUnassigned && (
      f.leads.some((l) => l.locationId === null)
      || (unassignedRefunds && (unassignedRefunds.chargeEventCount > 0 || unassignedRefunds.issues.some((issue) => issue.count > 0)))
    ) ? [{ id: null, name: t("digest.catering.no_shop") }] : []),
  ];
  const sections: DigestSection[] = [];
  for (const shop of shops) {
    // Every section of this shop is finished against the shop (null = no shop set) and today.
    const can = (cap: DigestCapability) => digestCan(access, cap, { locationId: shop.id, day: f.today });
    const leads = f.leads.filter((l) => l.locationId === shop.id);
    const s = summarizeCateringShop(f, shop.id);
    const y: DigestLine[] = [];
    const ran = leads.filter((l) => l.eventDate === yesterday && RAN.has(l.stage))
      .sort((a, b) => timeWindowMinutes(a.timeWindow) - timeWindowMinutes(b.timeWindow));
    if (ran.length === 0) y.push({ label: t("digest.catering.yesterday_label"), text: t("digest.catering.none_yesterday"), tone: "info", href: pipeline });
    else {
      const problem = ran.some((l) => l.stage !== "completed" && !awaitingAutoComplete(l));
      y.push({
        label: t("digest.catering.yesterday_label"), tone: problem ? "issue" : "ok", href: pipeline,
        text: plural(t, s.ran, "digest.catering.ran_summary_one", "digest.catering.ran_summary_other", {
          guests: s.guests === null ? "—" : s.guests, completed: money(s.completedCents), confirmed: money(s.confirmedCents),
        }),
      });
      for (const l of ran) {
        const status = l.stage === "completed" ? "digest.catering.fulfilled" : awaitingAutoComplete(l) ? "digest.catering.auto_completes" : "digest.catering.not_completed";
        y.push({
          label: who(l), href: leadHref(l), tone: l.stage === "completed" ? "ok" : awaitingAutoComplete(l) ? "info" : "issue",
          text: `${time(l)} · ${size(l)} · ${money(l.valueCents)} · ${t(status)}`,
        });
      }
    }
    for (const l of leads.filter((x) => f.lostYesterdayIds.includes(x.id))) {
      y.push({ label: who(l), text: t("digest.catering.lost"), tone: "issue", href: leadHref(l) });
    }
    const created = leads.filter((l) => l.createdDay === yesterday);
    // New inquiries sit in the board's stage columns.
    if (created.length === 0) y.push({ label: t("digest.catering.inquiries_label"), text: t("digest.catering.no_new_inquiries"), tone: "info", href: stagesHref });
    else {
      const bySource = new Map<string, number>();
      for (const l of created) bySource.set(source(l.leadSource), (bySource.get(source(l.leadSource)) ?? 0) + 1);
      y.push({
        label: t("digest.catering.inquiries_label"), tone: "info", href: stagesHref,
        text: plural(t, created.length, "digest.catering.new_inquiries_one", "digest.catering.new_inquiries_other", { sources: [...bySource].map(([k, v]) => `${k} ${v}`).join(", ") }),
      });
    }
    const quotes = f.quotesSentYesterday.filter((q) => q.locationId === shop.id);
    if (quotes.length > 0) y.push({
      label: t("digest.catering.quotes_label"), tone: "info", href: quotes.length === 1 ? digestLink(ctx, { to: "quotes", quote: quotes[0]!.id }, { to: "quotes" }) : quotesHref,
      text: plural(t, quotes.length, "digest.catering.quotes_sent_one", "digest.catering.quotes_sent_other", { money: money(quotes.reduce((a, q) => a + q.totalCents, 0)) }),
    });
    // Polish item 4: the order code + customer, never "toast:<uuid>"; an order already listed
    // under "ran" is not repeated here.
    const ranIds = new Set(ran.map((l) => l.id));
    for (const l of leads.filter((x) => x.leadSource && PLATFORM.has(x.leadSource) && !ranIds.has(x.id) && (x.createdDay === yesterday || x.eventDate === yesterday))) {
      const code = cateringOrderCode(l);
      y.push({ label: source(l.leadSource), tone: "info", href: leadHref(l), text: code ? t("digest.catering.scan_order", { ref: code, contact: who(l) }) : t("digest.catering.scan_order_nocode", { contact: who(l) }) });
    }
    if (f.refundDigest === undefined) {
      const refunds = f.refundsYesterday.filter((r) => r.locationId === shop.id);
      if (refunds.length > 0) y.push({
        label: t("digest.catering.issues_label"), tone: "issue", href: pipeline,
        text: plural(t, refunds.length, "digest.catering.refunds_one", "digest.catering.refunds_other", { money: money(refunds.reduce((a, r) => a + r.amountCents, 0)) }),
      });
    }
    const refundGroups = new Map<string, DigestLine[]>();
    const refundShop = refundShops?.get(shop.id);
    if (refundShop && f.refundDigest?.kind === "live") {
      for (const line of cateringRefundLines(refundShop, language, refundHref, f.refundDigest.coverage, f.refundDigest.panelAvailable)) {
        const group = refundGroups.get(line.label);
        if (group) group.push(line);
        else refundGroups.set(line.label, [line]);
      }
    }
    const overdue = leads.filter((l) => OPEN.has(l.stage) && l.followUpDate !== null && l.followUpDate < f.today);
    if (overdue.length > 0) y.push({ label: t("digest.catering.issues_label"), tone: "issue", href: followUpsHref, text: plural(t, overdue.length, "digest.catering.overdue_followups_one", "digest.catering.overdue_followups_other") });
    // "Needs action" opens the board's follow-ups list when this shop has one due (the board lists every follow-up
    // due through today in a non-terminal stage), else the stage board.
    const followUpDue = leads.some((l) => l.followUpDate !== null && l.followUpDate <= f.today && l.stage !== "completed" && l.stage !== "lost");
    const actionHref = followUpDue ? followUpsHref : stagesHref;

    const qty = (n: number) => new Intl.NumberFormat(language === "es" ? "es-US" : "en-US", { maximumFractionDigits: 2 }).format(n);
    /** The prep ledger for one order, or null when it has none (said ONCE per list — item 5). */
    const prepText = (l: CateringLeadFact): string | null => {
      if (l.prep === null || l.prep.length === 0) return null;
      const byDate = new Map<string, PrepLoadLine[]>();
      for (const p of l.prep) byDate.set(p.needDate, [...(byDate.get(p.needDate) ?? []), p]);
      const dated = [...byDate].sort(([a], [b]) => a.localeCompare(b));
      // Plan §2.6: at most 5 items inside the line, then "+N" — ONE budget for the whole order line, across every
      // prep date (date order, then ledger order). A date whose items all fall past the budget is not named; its
      // items are in the "+N".
      const total = dated.reduce((a, [, list]) => a + list.length, 0);
      let budget = LINE_ITEMS_MAX;
      const groups: string[] = [];
      for (const [date, list] of dated) {
        if (budget === 0) break;
        const shown = list.slice(0, budget).map((p) => {
          const name = language === "es" && p.nameEs ? p.nameEs : p.name;
          if (p.portion) return `${qty(p.qty)} × ${name} (${t(`digest.catering.portion.${p.portion}` as TranslationKey)})`;
          return p.unit ? `${qty(p.qty)} ${p.unit} ${name}` : `${qty(p.qty)} × ${name}`;
        });
        budget -= shown.length;
        groups.push(t("digest.catering.prep_load", { date: formatDateLabel(date, language), items: shown.join(", ") }));
      }
      const text = groups.join(" · ");
      // An order with MORE THAN ONE prep date (named or not) sets the "+N" apart with " · ", so it never reads as
      // the last date's (P3 sweep 1, item C). A single-date order keeps ", +N" byte for byte.
      const sep = dated.length > 1 ? " · " : ", ";
      return total > LINE_ITEMS_MAX ? `${text}${sep}${t("digest.catering.prep_more", { n: total - LINE_ITEMS_MAX })}` : text;
    };
    // Published staffing (digests round 3, PR 2). Every line `needs: "published_staffing"` (the builders set it);
    // nothing here asks who the recipient is. A shop with no entry (or no `schedule` at all) gets no line of any kind.
    // "Schedule not available" is said ONCE per shop per digest: in the first of Today / Tomorrow with booked orders.
    const scheduleFact = shop.id === null ? undefined : f.schedule?.[shop.id];
    const rosters = scheduleFact ? scheduleDays(scheduleFact, [f.today, tomorrow]) : null;
    let notAvailableSaid = false;
    const staffingLines = (day: string): DigestLine[] => {
      if (!scheduleFact || shop.id === null) return [];
      const sc = { t, language };
      if (rosters === null) {
        if (notAvailableSaid) return [];
        notAvailableSaid = true;
        return [scheduleNotAvailableLine(sc)];
      }
      const roster = rosters[day === f.today ? 0 : 1]!;
      // Today's roster opens reconcile, else stations (null when neither opens); tomorrow's has no screen in the app.
      const href = day === f.today ? digestLink(ctx, { to: "reconcile", location: shop.id }, { to: "stations", location: shop.id }) : null;
      return [staffScheduledLine(sc, roster, href)];
    };
    const outlook = (day: string, emptyKey: TranslationKey, label: TranslationKey): DigestLine[] => {
      const list = leads.filter((l) => l.eventDate === day && UPCOMING.has(l.stage))
        .sort((a, b) => timeWindowMinutes(a.timeWindow) - timeWindowMinutes(b.timeWindow));
      if (list.length === 0) return [{ label: t(label), text: t(emptyKey), tone: "info", href: bookedHref(shop.id, day) }];
      const isToday = day === f.today;
      const out: DigestLine[] = list.map((l) => ({
        label: who(l), href: leadHref(l), tone: isToday && l.payment?.kind === "due" ? "issue" as const : "info" as const,
        text: (isToday ? [
          l.timeWindow?.trim() ? t("digest.catering.ready_by", { time: time(l) }) : t("digest.catering.time_unknown"),
          size(l),
          t(l.isDelivery ? "digest.catering.delivery" : "digest.catering.pickup"),
          l.isDelivery && scope.showAddresses && l.deliveryAddress?.trim() ? l.deliveryAddress.trim() : null,
          paymentText(l.payment),
          l.instructions && l.instructions.length > 0 ? t("digest.catering.instructions", { text: l.instructions.map((x) => `"${x}"`).join(", ") }) : null,
          prepText(l),
        ] : [time(l), size(l), t(l.isDelivery ? "digest.catering.delivery" : "digest.catering.pickup"), prepText(l)]).filter((x): x is string => !!x).join(" · "),
      }));
      // Today: readiness, then the published roster, then the stations line. Tomorrow: the roster after the orders.
      if (isToday && shop.id !== null) out.push(...readinessLines(shop.id), ...staffingLines(day), ...staffLines(shop.id));
      if (!isToday) out.push(...staffingLines(day));
      const noPrep = list.filter((l) => prepText(l) === null).length;
      // The day's section on the Prep demand page (live; this shop only, else the board as before).
      const prepDayHref = shop.id === null ? pipeline
        : digestLink(ctx, { to: "prep_demand", location: shop.id, tab: "prep", day }, { to: "pipeline" });
      if (noPrep > 0) out.push({ label: t(label), href: prepDayHref, tone: "info", text: plural(t, noPrep, "digest.catering.no_prep_footnote_one", "digest.catering.no_prep_footnote_other") });
      return out;
    };

    function paymentText(p: PaymentState | undefined): string | null {
      if (!p) return null;
      return p.kind === "platform" ? t("digest.catering.pay_platform") : p.kind === "paid" ? t("digest.catering.pay_paid", { money: money(p.cents) })
        : p.kind === "due" ? t("digest.catering.pay_due", { money: money(p.cents) }) : t("digest.catering.pay_none");
    }
    const ozText = (oz: number) => new Intl.NumberFormat(language === "es" ? "es-US" : "en-US", { maximumFractionDigits: 1 }).format(oz);
    function readinessLines(locationId: string): DigestLine[] {
      const r = f.readiness?.[locationId];
      const label = t("digest.catering.readiness_label");
      // The shop's raw / SKU tab on Prep demand (live); no link when the page would not list this shop.
      const href = digestLink(ctx, { to: "prep_demand", location: locationId, tab: "sku" });
      if (!r) return [];
      // A failed read is UNKNOWN, not an issue (digests round 3).
      if (r.kind === "error") return [{ label, text: t("digest.v2.could_not_load"), tone: "info", href, unknown: true }];
      if (r.kind === "unavailable") return [{ label, text: t("digest.v2.not_available"), tone: "info", href, unknown: true }];
      const v = r.value;
      const lines: DigestLine[] = [];
      if (v.rows.length === 0 && v.unresolvedChoiceLines === 0 && v.noRecipeLines === 0) return [{ label, text: t("digest.catering.readiness_none"), tone: "info", href }];
      for (const row of v.rows) {
        // Not counted yet: on hand could not be checked (UNKNOWN).
        if (!row.counted) { lines.push({ label: row.skuName, href, tone: "info", unknown: true, text: t("digest.catering.readiness_uncounted", { need: ozText(row.needOz) }) }); continue; }
        if ((row.shortOz ?? 0) > 0) lines.push({
          label: row.skuName, href, tone: "issue",
          text: t("digest.catering.readiness_short", { need: ozText(row.needOz), have: ozText(row.onHandOz ?? 0), short: ozText(row.shortOz!) })
            + (row.orderPacks ? ` · ${plural(t, row.orderPacks, "digest.catering.readiness_order_one", "digest.catering.readiness_order_other")}` : ""),
        });
      }
      const covered = v.rows.filter((row) => row.counted && row.shortOz !== null && row.shortOz <= 0).length;
      const unsized = v.rows.filter((row) => row.counted && row.shortOz === null).length;
      if (covered > 0) lines.push({ label, href, tone: "ok", text: plural(t, covered, "digest.catering.readiness_covered_one", "digest.catering.readiness_covered_other") });
      // No pack size to compare, or no recipe / a customer choice: could not be checked (UNKNOWN).
      if (unsized > 0) lines.push({ label, href, tone: "info", unknown: true, text: plural(t, unsized, "digest.catering.readiness_unsized_one", "digest.catering.readiness_unsized_other") });
      const unchecked = v.unresolvedChoiceLines + v.noRecipeLines;
      if (unchecked > 0) lines.push({ label, href, tone: "info", unknown: true, text: plural(t, unchecked, "digest.catering.readiness_unchecked_one", "digest.catering.readiness_unchecked_other") });
      return lines;
    }
    function staffLines(locationId: string): DigestLine[] {
      const r = f.staff?.[locationId];
      const label = t("digest.catering.staff_label");
      const href = digestLink(ctx, { to: "stations", location: locationId });
      if (!r) return [];
      if (r.kind !== "ok") return [{ label, text: t(r.kind === "error" ? "digest.v2.could_not_load" : "digest.v2.not_available"), tone: "info", href, unknown: true }];
      const onStation = r.value.onStation.map((p) => `${p.firstName} (${p.station})`).join(", ");
      // §2.5: "schedule not connected" is false for a recipient who now gets the published roster, so it is dropped
      // for one the gate admits to `published_staffing` at THIS shop (`can` is bound to the shop above) and kept byte
      // for byte for everyone else. It depends on the gate only, never on whether a schedule fact exists.
      const suffix = can("published_staffing") ? [] : [t("digest.catering.schedule_not_connected")];
      // Someone on a station now is a to-do for the day (attention); nobody on one is plain information.
      return [{ label, href, tone: onStation ? "attention" : "info", text: [onStation || t("digest.catering.staff_none"), ...suffix].join(" · ") }];
    }

    const action: DigestLine[] = [];
    for (const l of leads.filter((x) => OPEN.has(x.stage) && x.eventDate !== null && x.eventDate >= f.today && x.eventDate <= tomorrow)) {
      action.push({ label: who(l), tone: "issue", href: leadHref(l), text: t("digest.catering.unconfirmed", { date: formatDateLabel(l.eventDate!, language) }) });
    }
    for (const l of leads.filter((x) => UPCOMING.has(x.stage) && x.dueCents > 0 && x.eventDate !== null && x.eventDate >= yesterday && x.eventDate <= tomorrow)) {
      action.push({ label: who(l), tone: "issue", href: leadHref(l), text: t("digest.catering.unpaid", { money: money(l.dueCents), date: formatDateLabel(l.eventDate!, language) }) });
    }
    const open = f.openQuotes.filter((q) => q.locationId === shop.id).length;
    if (open > 0) action.push({ label: t("digest.catering.quotes_label"), tone: "info", href: quotesHref, text: plural(t, open, "digest.catering.awaiting_customer_one", "digest.catering.awaiting_customer_other") });
    if (action.length === 0) action.push({ label: t("digest.catering.needs_action"), text: t("digest.catering.none_action"), tone: "ok", href: actionHref });

    const crossCheck: DigestLine[] = [];
    const toRing = toastRingLines(f.toRingInToast ?? [], shop.id, f.today, language, baseUrl, viewer);
    const crossHref = salesCateringHref(shop.id, yesterday);
    const orders = (f.toastCrossCheck?.orders ?? []).filter((o) => o.location_id === shop.id && o.event_date === yesterday);
    for (const status of ["not_rung_in_toast", "amount_mismatch"] as const) {
      const affected = orders.filter((o) => o.status === status);
      if (affected.length > 0) crossCheck.push({
        label: shop.name, tone: "issue", href: crossHref,
        text: t(`digest.catering.cross_check.${status}`, { n: affected.length, codes: affected.map((o) => o.order_number ?? t("digest.catering.cross_check.no_code")).join(", ") }),
      });
    }
    const orphans = (f.toastCrossCheck?.orphans ?? []).filter((o) => o.location_id === shop.id && o.business_date === yesterday);
    if (orphans.length > 0) crossCheck.push({ label: shop.name, tone: "issue", href: crossHref,
      text: t("digest.catering.cross_check.orphans", { n: orphans.length, money: money(orphans.reduce((sum, o) => sum + o.amount_cents, 0)) }) });
    const drafts: SectionDraft[] = [
      { title: `${shop.name} · ${t("digest.catering.yesterday", { date: formatDateLabel(yesterday, language) })}`, lines: y, href: salesCateringHref(shop.id, yesterday) },
      ...Array.from(refundGroups, ([label, lines]) => ({
        title: `${shop.name} · ${label}`, lines, cap: lines.length, href: refundHref,
      })),
      { title: `${shop.name} · ${t("digest.catering.today", { date: formatDateLabel(f.today, language) })}`, lines: outlook(f.today, "digest.catering.none_today", "digest.catering.today_label"), href: bookedHref(shop.id, f.today) },
      { title: `${shop.name} · ${t("digest.catering.tomorrow", { date: formatDateLabel(tomorrow, language) })}`, lines: outlook(tomorrow, "digest.catering.none_tomorrow", "digest.catering.tomorrow_label"), href: bookedHref(shop.id, tomorrow) },
      { title: `${shop.name} · ${t("digest.catering.needs_action")}`, lines: action, href: actionHref },
      // Present only when a line is left for this recipient: finishSection decides from the allowed lines.
      { title: `${shop.name} · ${t("digest.catering.cross_check.title", { date: formatDateLabel(yesterday, language) })}`, lines: crossCheck, href: crossHref },
      { title: `${shop.name} · ${t("digest.catering.to_ring.title")}`, lines: toRing, href: digestLink(ctx, { to: "pipeline", anchor: "to_ring" }) },
    ];
    sections.push(...finishSections(drafts, { t, can }));
  }
  return sections;
}

export function renderCateringDigest(
  f: CateringFacts,
  scope: CateringScope,
  env: Envelope,
): ComposedEmail {
  const t = (key: TranslationKey, params?: Record<string, string | number>) => serverT(env.language, key, params);
  const sections = composeCateringSections(f, scope, env.language, env.baseUrl, env.viewer, env.access);
  const ids: Array<string | null> = [...scope.locations.map((l) => l.id), ...(scope.includeUnassigned ? [null] : [])];
  const sums = ids.map((id) => summarizeCateringShop(f, id));
  const date = formatDateLabel(f.today, env.language);
  return renderDigest(env, {
    subject: t("digest.catering.subject", { date, yesterday: sums.reduce((a, s) => a + s.ran, 0), today: sums.reduce((a, s) => a + s.today, 0) }),
    heading: t("digest.catering.heading", { date }),
    preheader: t("digest.catering.preheader"),
    intro: f.refundDigest?.kind === "unavailable"
      ? [cateringRefundUnavailableLine(env.language, f.refundDigest.panelAvailable)] : [],
    sections,
    cta: { label: t("digest.cta.open_pipeline"), url: digestLink({ baseUrl: env.baseUrl, viewer: env.viewer }, { to: "pipeline" }) },
  });
}

// ── Email shell ─────────────────────────────────────────────────────────────────────────────

const TONE = {
  ok: { mark: "✓", color: "#14532D" },
  issue: { mark: "!", color: "#B42318" },
  info: { mark: "•", color: "#5B5B5B" },
  /** A to-do (the brand link blue). */
  attention: { mark: "→", color: "#1F4E79" },
} as const;
/** The `?` mark: an unknown line (not also an issue) and an unknown section status. Dark amber, 5.5:1+. */
const UNKNOWN_MARK = { mark: "?", color: "#8A5700" } as const;

/** A line's mark: an unknown line that is not an issue prints `?`; an issue that is also unknown stays `!`. */
export function lineMark(l: Pick<DigestLine, "tone" | "unknown">): { mark: string; color: string } {
  return l.unknown === true && l.tone !== "issue" ? UNKNOWN_MARK : TONE[l.tone];
}
/** A section status's mark: `!` issue, `?` unknown, `→` to do, `✓` ok. */
export function statusMark(s: DigestSectionStatus): { mark: string; color: string } {
  return s.tone === "issue" ? TONE.issue : s.tone === "unknown" ? UNKNOWN_MARK : s.tone === "todo" ? TONE.attention : TONE.ok;
}

/** A link in the digest: visibly a link (brand blue, underlined) so a reader sees each line is tappable. */
const LINK_STYLE = "color:#1F4E79;font-weight:700;text-decoration:underline;";

/** Everything renderDigest needs besides the envelope. */
export interface DigestDocument {
  subject: string; heading: string; preheader: string; intro: DigestLine[]; sections: DigestSection[];
  /** The general fallback link at the bottom; null url = the app's front door (the dashboard). */
  cta: { label: string; url: string | null };
}

/**
 * The email shell, pure: finished sections in, subject + HTML + text out. Each section's status prints beside
 * its title (HTML and text). Exported so tests can render hand-built sections.
 */
export function renderDigest(env: Envelope, d: DigestDocument): ComposedEmail {
  const t = (key: TranslationKey, params?: Record<string, string | number>) => serverT(env.language, key, params);
  // Only FINISHED intro lines print (finishIntro): a gated intro line that skipped the cut is never shown.
  const intro = finishedIntro(d.intro);
  const preview = env.previewFor ? t("digest.preview_banner", { name: env.previewFor.name, email: env.previewFor.email ?? "—" }) : null;
  const ctaUrl = d.cta.url ?? `${env.baseUrl.replace(/\/+$/, "")}/dashboard`;
  const a = (href: string | null, text: string, style = LINK_STYLE) => href
    ? `<a href="${escapeHtml(href)}" style="${style}">${escapeHtml(text)}</a>`
    : escapeHtml(text);
  const lineText = (l: DigestLine) => l.items && l.items.length > 0 ? l.items.map((x) => a(x.href, x.text)).join(", ") : escapeHtml(l.text);
  const row = (l: DigestLine) =>
    `<tr><td style="width:20px;vertical-align:top;font-weight:700;color:${lineMark(l).color};">${escapeHtml(lineMark(l).mark)}</td>` +
    `<td style="padding:0 0 8px;">${l.href ? a(l.href, l.label) : `<strong>${escapeHtml(l.label)}</strong>`}: ${lineText(l)}</td></tr>`;
  const table = (lines: DigestLine[]) => `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${lines.map(row).join("")}</table>`;
  // A section whose screen shows the CURRENT day (not the digest's) says so on its link (plan §3.3).
  const openLabel = (s: DigestSection) => t(s.live ? "digest.section.open_live" : "digest.section.open");
  const statusHtml = (s: DigestSection) => s.status
    ? ` <span style="font-size:14px;font-weight:700;color:${statusMark(s.status).color};">— ${escapeHtml(statusMark(s.status).mark)} ${escapeHtml(s.status.text)}</span>`
    : "";
  const sectionHtml = (s: DigestSection) =>
    `<h2 style="margin:20px 0 4px;font-size:17px;">${escapeHtml(s.title)}${statusHtml(s)}</h2>` +
    (s.href ? `<p style="margin:0 0 8px;font-size:14px;">${a(s.href, openLabel(s))}</p>` : "") +
    table(s.lines);
  const bodyHtml = [
    preview ? `<p style="margin:0 0 16px;padding:8px 12px;background:#FFF3D4;font-weight:700;">${escapeHtml(preview)}</p>` : "",
    intro.length > 0 ? table(intro) : "",
    ...d.sections.map(sectionHtml),
  ].join("");
  const textLine = (l: DigestLine) => [
    `${lineMark(l).mark} ${l.label}: ${l.text}`,
    ...(l.items && l.items.length > 0 ? l.items.filter((x) => x.href).map((x) => `  ${x.text}: ${x.href}`) : l.href ? [`  ${l.href}`] : []),
  ].join("\n");
  const text = [
    ...(preview ? [preview, ""] : []),
    d.heading, "",
    ...intro.map(textLine),
    ...d.sections.flatMap((s) => ["", s.status ? `${s.title} — ${statusMark(s.status).mark} ${s.status.text}` : s.title, ...(s.href ? [`${openLabel(s)} ${s.href}`] : []), ...s.lines.map(textLine)]),
    "", `${d.cta.label}: ${ctaUrl}`, "", t("digest.footer", { tenant: TENANT_NAME }),
  ].join("\n");
  const html = renderEmailLayout({
    preheader: d.preheader, heading: d.heading, bodyHtml,
    cta: { label: d.cta.label, url: escapeHtml(ctaUrl) },
    footerNote: t("digest.footer", { tenant: TENANT_NAME }),
  });
  return { subject: preview ? `${t("digest.preview_subject_prefix")} ${d.subject}` : d.subject, html, text };
}
