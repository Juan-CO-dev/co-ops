import { describe, expect, it } from "vitest";
import en from "@/lib/i18n/en.json";
import es from "@/lib/i18n/es.json";
import { formatCents, formatDateLabelWithYear } from "@/lib/i18n/format";
import { renderCateringDigest, type CateringFacts, type CateringScope } from "@/lib/report-digests-compose";
import {
  CATERING_REFUND_ISSUE_KINDS,
  cateringRefundLines,
  type CateringRefundCoverage,
  type CateringRefundDigest,
  type CateringRefundIssueFact,
  type CateringRefundShopFact,
} from "@/lib/report-digests-refunds-compose";

const A = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Shop A" };
const B = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Shop B" };
const scope = { locations: [A], includeUnassigned: false };
const facts: CateringFacts = {
  today: "2026-10-07",
  leads: [],
  lostYesterdayIds: [],
  quotesSentYesterday: [],
  openQuotes: [],
  refundsYesterday: [{ locationId: A.id, amountCents: 9911 }],
};
const ACTIVE: CateringRefundCoverage = { observation: "active", noticesOn: true };

function mail(language: "en" | "es", refundDigest: CateringRefundDigest, recipient: CateringScope = scope, today = facts.today) {
  const { html, text } = renderCateringDigest({ ...facts, today, refundDigest }, recipient, {
    language, baseUrl: "https://ops.example.com",
  });
  return [html.replace(/&#0*39;|&#x27;|&apos;/gi, "'"), text];
}

function shop(overrides: Partial<CateringRefundShopFact> = {}): CateringRefundShopFact {
  return { locationId: A.id, chargeEventCents: 0, chargeEventCount: 0, approximateDateCount: 0, issues: [], ...overrides };
}

function live(shops: CateringRefundShopFact[], coverage = ACTIVE, panelAvailable = true): CateringRefundDigest {
  return { kind: "live", shops, coverage, panelAvailable };
}

const locales = [
  {
    language: "en", lexicon: en, empty: "No catering yesterday",
    dontRefund: "Don't refund again.",
    verify: "Verify in the refund panel before reimbursing. Don't pay another way until you've checked.",
    noBaselineAction: "No action unless",
  },
  {
    language: "es", lexicon: es, empty: "Ayer no hubo catering",
    dontRefund: "No vuelvas a reembolsar.",
    verify: "antes de devolver el dinero. No pagues por otra vía hasta",
    noBaselineAction: "Solo actúa si",
  },
] as const;

describe.each(locales)("live refund digest ($language)", ({ language, lexicon, empty, dontRefund, verify, noBaselineAction }) => {
  function translated(key: keyof typeof lexicon, count: number) {
    return lexicon[key].replace("{n}", String(count));
  }

  it("reports an unavailable read exactly once, suppresses legacy refund facts and keeps the rest of the email", () => {
    for (const body of mail(language, { kind: "unavailable" }, { locations: [A, B], includeUnassigned: true })) {
      expect(body.split(lexicon["digest.catering.refund.unavailable"])).toHaveLength(2);
      expect(body).toContain(empty);
      expect(body).not.toContain(formatCents(9911, language));
    }
  });

  it("keeps a zero-transition day distinct from an unavailable read and suppresses legacy facts", () => {
    for (const body of mail(language, live([shop()]))) {
      expect(body).toContain(empty);
      expect(body).not.toContain(lexicon["digest.catering.refund.unavailable"]);
      expect(body).not.toContain(formatCents(9911, language));
      expect(body).not.toContain(formatCents(0, language));
    }
  });

  it.each([1, 2])("shows a charge-only day once with %i approximate date(s), and coverage while observation is paused", (count) => {
    const cents = 4100 * count;
    const approximateKey = count === 1 ? "digest.catering.refund.approximate_one" : "digest.catering.refund.approximate_other";
    const reportKey = count === 1 ? "digest.catering.refund.reported_one" : "digest.catering.refund.reported_other";
    for (const body of mail(language, live([
      shop({ chargeEventCount: count, chargeEventCents: cents, approximateDateCount: count }),
    ], { observation: "paused", noticesOn: false }))) {
      expect(body).toContain(lexicon["digest.catering.refund.money_label"]);
      expect(body).toContain(translated(reportKey, count).replace("{money}", formatCents(cents, language)));
      expect(body.split(formatCents(cents, language))).toHaveLength(2);
      expect(body).toContain(translated(approximateKey, count));
      expect(body).toContain(lexicon["digest.catering.refund.observation_paused"]);
      expect(body).toContain(lexicon["digest.catering.refund.notices_paused"]);
      expect(body).not.toMatch(/charge events|eventos de cargo/i);
    }
  });

  it.each([1, 2])("shows %i poll-only successes separately and tells staff not to refund again", (count) => {
    for (const body of mail(language, live([shop({ issues: [{ kind: "first_observed_success", count }] })],
      { observation: "limited", noticesOn: true }))) {
      const key = count === 1 ? "digest.catering.refund.first_observed_success_one" : "digest.catering.refund.first_observed_success_other";
      expect(body).toContain(translated(key, count));
      expect(body).toContain(dontRefund);
      expect(body).not.toContain(lexicon["digest.catering.refund.observation_limited"]);
      expect(body).not.toContain(lexicon["digest.catering.refund.money_label"]);
      expect(body).not.toContain(formatCents(0, language));
    }
  });

  it.each([1, 2])("shows the dated failure then %i successful Stripe refunds first found with notices off", (count) => {
    const noticesOff: CateringRefundCoverage = { observation: "active", noticesOn: false };
    const failure = lexicon["digest.catering.refund.failed_one"];
    const earlier = live([shop({
      chargeEventCount: 1, chargeEventCents: 4100, issues: [{ kind: "failed", count: 1 }],
    })], noticesOff);
    for (const body of mail(language, earlier)) {
      expect(body.split(failure)).toHaveLength(2);
      expect(body).toContain(lexicon["digest.catering.refund.failure_money_caveat"]);
      expect(body).toContain(formatCents(4100, language));
      expect(body).not.toContain(dontRefund);
    }
    const key = count === 1 ? "digest.catering.refund.mirror_discovery_succeeded_one" : "digest.catering.refund.mirror_discovery_succeeded_other";
    const next = live([shop({ issues: [{ kind: "mirror_discovery_succeeded", count }] })], noticesOff);
    for (const body of mail(language, next, scope, "2026-10-08")) {
      expect(body).toContain(translated(key, count));
      expect(body).not.toContain(lexicon["digest.catering.refund.notices_paused"]);
      expect(body).toContain(dontRefund);
      expect(body).not.toContain(failure);
      expect(body).not.toContain(lexicon["digest.catering.refund.money_label"]);
      expect(body).not.toMatch(/nothing was refunded|no se reembolsó nada/i);
    }
  });

  it.each(["paused", "limited"] as const)("only prints %s coverage and paused notices for the shop with refund dollars", (observation) => {
    const shops = [shop(), shop({ locationId: B.id, chargeEventCount: 1, chargeEventCents: 25 })];
    for (const body of mail(language, live(shops, { observation, noticesOn: false }), { locations: [A, B], includeUnassigned: false })) {
      expect(body).not.toContain(`${A.name} · ${lexicon["digest.catering.refund.coverage_label"]}`);
      expect(body).toContain(`${B.name} · ${lexicon["digest.catering.refund.coverage_label"]}`);
      expect(body.split(lexicon[`digest.catering.refund.observation_${observation}`])).toHaveLength(2);
      expect(body.split(lexicon["digest.catering.refund.notices_paused"])).toHaveLength(2);
    }
  });

  it("does not apply the successful-refund instruction to pending or unknown refunds", () => {
    const pendingOrUnknown = live([shop({ issues: [
      { kind: "pending", count: 1 },
      { kind: "current_pending", count: 1 },
      { kind: "check_current_status", count: 1 },
      { kind: "current_status_unknown", count: 1 },
      { kind: "mirror_discovery", count: 1 },
    ] })]);
    for (const body of mail(language, pendingOrUnknown)) {
      expect(body).toContain(lexicon["digest.catering.refund.mirror_discovery_one"]);
      expect(body).toContain(lexicon["digest.catering.refund.current_status_unknown_one"]);
      expect(body).not.toContain(dontRefund);
    }
  });

  it.each([
    { count: 1, cents: 0 },
    { count: 2, cents: 0 },
    { count: 1, cents: 4600 },
    { count: 2, cents: 4700 },
  ])("qualifies $cents reported cents after $count same-order failures and later successes", ({ count, cents }) => {
    const day = "2026-09-19";
    const issues: CateringRefundIssueFact[] = [
      { kind: "failed_same_order_success", count, earlierSuccessDay: day },
      { kind: "first_observed_success", count },
      { kind: "recovered", count: 1 },
    ];
    const amount = shop({ chargeEventCount: cents > 0 ? 1 : 0, chargeEventCents: cents, issues });
    for (const body of mail(language, live([amount]))) {
      const earlierKey = count === 1 ? "digest.catering.refund.earlier_success_day_one" : "digest.catering.refund.earlier_success_day_other";
      expect(body).toContain(verify);
      expect(body.split(lexicon["digest.catering.refund.failure_money_caveat"])).toHaveLength(2);
      expect(body).toContain(lexicon[earlierKey].replace("{date}", formatDateLabelWithYear(day, language)));
      expect(body).toContain(lexicon["digest.catering.refund.recovered_one"]);
      expect(body).toContain(dontRefund);
      expect(body.split(formatCents(cents, language))).toHaveLength(cents > 0 ? 2 : 1);
      expect(body).not.toMatch(/nothing was refunded|no se reembolsó nada|replacement|reemplazó|dispute|disputa|expired card|tarjeta vencida/i);
    }
  });

  it.each([1, 2])("renders every scoped class at count %i in both formats, in presentation order", (count) => {
    const issues: CateringRefundIssueFact[] = CATERING_REFUND_ISSUE_KINDS.map((kind) => ({ kind, count })).reverse();
    const shops = [
      shop({ issues }),
      shop({ locationId: B.id, chargeEventCount: 3, chargeEventCents: 9815, issues: [{ kind: "void_checkout_coverage", count: 9 }] }),
      shop({ locationId: null, chargeEventCount: 2, chargeEventCents: 7620 }),
    ];
    for (const body of mail(language, live(shops))) {
      for (const { kind } of issues) {
        const key = `digest.catering.refund.${kind}_${count === 1 ? "one" : "other"}` as const;
        expect(body).toContain(translated(key, count));
      }
      expect(body).toContain(noBaselineAction);
      expect(body.indexOf(lexicon["digest.catering.refund.observed_label"])).toBeLessThan(body.indexOf(lexicon["digest.catering.refund.notice_label"]));
      expect(body.indexOf(lexicon["digest.catering.refund.notice_label"])).toBeLessThan(body.indexOf(lexicon["digest.catering.refund.check_label"]));
      expect(body).not.toContain(translated("digest.catering.refund.void_checkout_coverage_other", 9));
      expect(body).not.toContain(B.name);
      expect(body).not.toContain(formatCents(9815, language));
      expect(body).not.toContain(formatCents(7620, language));
    }
    for (const body of mail(language, live(shops), { locations: [A], includeUnassigned: true })) {
      expect(body).toContain(formatCents(7620, language));
      expect(body).not.toContain(formatCents(9815, language));
    }
  });

  it("prints a turn-on backlog as one coverage sentence plus only eligible receipt follow-up", () => {
    const backlog = translated("digest.catering.refund.baseline_receipt_coverage_other", 50);
    for (const body of mail(language, live([shop({ issues: [
      { kind: "baseline_receipt", count: 1 },
      { kind: "baseline_receipt_coverage", count: 50 },
    ] })]))) {
      expect(body.split(backlog)).toHaveLength(2);
      expect(body).toContain(lexicon["digest.catering.refund.baseline_receipt_one"]);
      expect(body).toContain(noBaselineAction);
    }
  });

  it.each([1, 2])("gives a reachable action for every panel-dependent issue at count %i", (count) => {
    const issues: CateringRefundIssueFact[] = CATERING_REFUND_ISSUE_KINDS.map(kind => ({ kind, count }));
    const affected = shop({ issues });
    const issuer = language === "en"
      ? "Check with the person who issued this refund in Stripe before reimbursing."
      : "Antes de devolver el dinero, consulta con la persona que emitió este reembolso en Stripe.";
    const panel = /\bpanel\b/i;
    const panelLines = cateringRefundLines(affected, language, null, ACTIVE, true);
    const offLines = cateringRefundLines(affected, language, null, ACTIVE, false);
    const actionLines = panelLines.filter(line => panel.test(line.text));
    expect(actionLines).toHaveLength(14);
    expect(offLines).toHaveLength(panelLines.length);
    panelLines.forEach((line, index) => {
      if (panel.test(line.text)) expect(offLines[index]?.text).toContain(issuer);
      else expect(offLines[index]).toEqual(line);
    });
    for (const body of mail(language, live([affected], ACTIVE, false))) {
      expect(body).not.toMatch(panel);
      expect(body.split(issuer)).toHaveLength(actionLines.length + 1);
    }
    for (const body of mail(language, live([affected]))) {
      expect(body).toMatch(panel);
      expect(body).not.toContain(issuer);
    }
  });
});
