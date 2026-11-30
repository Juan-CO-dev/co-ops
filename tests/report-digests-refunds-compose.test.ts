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
const SUCCESS_KINDS = ["first_observed_success", "recovered", "mirror_discovery_succeeded"] as const;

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
    dontRefund: "Don't reimburse again in any way.",
    verify: "Verify in the refund panel before reimbursing. Don't pay another way until you've checked.",
    noBaselineAction: "No action unless",
  },
  {
    language: "es", lexicon: es, empty: "Ayer no hubo catering",
    dontRefund: "No devuelvas el dinero otra vez de ninguna forma.",
    verify: "antes de devolver el dinero. No pagues por otra vía hasta",
    noBaselineAction: "Solo actúa si",
  },
] as const;

describe.each(locales)("live refund digest ($language)", ({ language, lexicon, empty, dontRefund, verify, noBaselineAction }) => {
  function translated(key: keyof typeof lexicon, count: number) {
    return lexicon[key].replace("{n}", String(count));
  }

  it.each([false, true])("reports an unavailable read exactly once with panel availability %s", (panelAvailable) => {
    const key = panelAvailable ? "digest.catering.refund.unavailable_panel" : "digest.catering.refund.unavailable_issuer";
    for (const body of mail(language, { kind: "unavailable", panelAvailable }, { locations: [A, B], includeUnassigned: true })) {
      expect(body.split(lexicon[key])).toHaveLength(2);
      expect(body).toContain(empty);
      expect(body).not.toContain(formatCents(9911, language));
    }
  });

  it("keeps a zero-transition day distinct from an unavailable read and suppresses legacy facts", () => {
    for (const body of mail(language, live([shop()]))) {
      expect(body).toContain(empty);
      expect(body).not.toContain(lexicon["digest.catering.refund.unavailable_panel"]);
      expect(body).not.toContain(lexicon["digest.catering.refund.unavailable_issuer"]);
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

  it.each([1, 2])("shows %i poll-only successes separately and tells staff to hold all further reimbursement", (count) => {
    for (const body of mail(language, live([shop({ issues: [{ kind: "first_observed_success", count }] })],
      { observation: "limited", noticesOn: true }))) {
      const key = count === 1 ? "digest.catering.refund.first_observed_success_no_figure_one" : "digest.catering.refund.first_observed_success_no_figure_other";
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
    const key = count === 1 ? "digest.catering.refund.mirror_discovery_succeeded_no_figure_one" : "digest.catering.refund.mirror_discovery_succeeded_no_figure_other";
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

  it.each([1, 2])("success observations mention a figure only for the shop showing it (count %i)", (count) => {
    const scope = { locations: [A, B], includeUnassigned: false };
    const suffix = count === 1 ? "one" : "other";
    const figure = language === "en" ? "Stripe's reported dollar figure" : "la cifra informada por Stripe";
    const oldInstruction = /Don't refund again|No vuelvas a reembolsar/i;
    for (const kind of SUCCESS_KINDS) {
      const issues = [{ kind, count }];
      const noFigure = shop({ issues });
      const withFigure = shop({ locationId: B.id, chargeEventCount: 1, chargeEventCents: 8325, issues });
      const noFigureText = translated(`digest.catering.refund.${kind}_no_figure_${suffix}`, count);
      const figureText = translated(`digest.catering.refund.${kind}_${suffix}`, count);
      const lines = [noFigure, withFigure].map((shopFact) => cateringRefundLines(shopFact, language, null, ACTIVE, true)
        .find((line) => line.label === lexicon["digest.catering.refund.observed_label"])?.text);
      expect(lines).toEqual([noFigureText, figureText]);
      expect(noFigureText).not.toContain(figure);
      expect(figureText).toContain(figure);
      for (const line of [noFigureText, figureText]) {
        expect(line.split(dontRefund)).toHaveLength(2);
        expect(line).not.toMatch(oldInstruction);
      }
      for (const body of mail(language, live([noFigure, withFigure]), scope)) {
        expect(body.split(noFigureText)).toHaveLength(2);
        expect(body.split(figureText)).toHaveLength(2);
        expect(body.split(dontRefund)).toHaveLength(3);
        expect(body).not.toMatch(oldInstruction);
        expect(body.split(formatCents(withFigure.chargeEventCents, language))).toHaveLength(2);
      }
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
      expect(body.split(lexicon["digest.catering.refund.failure_money_caveat"])).toHaveLength(cents > 0 ? 2 : 1);
      expect(body).toContain(lexicon[earlierKey].replace("{date}", formatDateLabelWithYear(day, language)));
      const recoveredKey = cents > 0 ? "digest.catering.refund.recovered_one" : "digest.catering.refund.recovered_no_figure_one";
      expect(body).toContain(lexicon[recoveredKey]);
      expect(body).toContain(dontRefund);
      expect(body.split(formatCents(cents, language))).toHaveLength(cents > 0 ? 2 : 1);
      expect(body).not.toMatch(/nothing was refunded|no se reembolsó nada|replacement|reemplazó|dispute|disputa|expired card|tarjeta vencida/i);
    }
  });

  it("B3F-6 failure caveat appears once only beside a reported figure", () => {
    const failureKinds = ["failed", "canceled", "failed_same_order_success", "canceled_same_order_success"] as const;
    const caveat = lexicon["digest.catering.refund.failure_money_caveat"];
    const money = { chargeEventCount: 1, chargeEventCents: 8050 };
    const amount = formatCents(money.chargeEventCents, language);
    for (const kind of failureKinds) {
      const issues = [{ kind, count: 1 }];
      const action = kind === "failed" || kind === "canceled"
        ? lexicon["digest.catering.refund.check_failed"]
        : lexicon["digest.catering.refund.verify_order"];
      for (const body of mail(language, live([shop({ issues })]))) {
        expect(body).toContain(`${lexicon[`digest.catering.refund.${kind}_one`]} ${action}`);
        expect(body).not.toContain(caveat);
      }
      for (const body of mail(language, live([shop({ ...money, issues })]))) {
        expect(body).toContain(amount);
        expect(body.split(caveat)).toHaveLength(2);
      }
    }
    for (const body of mail(language, live([shop(money)]))) {
      expect(body).toContain(amount);
      expect(body).not.toContain(caveat);
    }
    const issues = failureKinds.map(kind => ({ kind, count: 1 }));
    for (const body of mail(language, live([shop({ ...money, issues })]))) {
      expect(body.split(caveat)).toHaveLength(2);
      expect(body.indexOf(caveat)).toBeGreaterThan(body.indexOf(lexicon["digest.catering.refund.canceled_same_order_success_one"]));
    }
    for (const body of mail(language, live([shop({ issues }), shop({ ...money, locationId: B.id })]), {
      locations: [A, B], includeUnassigned: false,
    })) {
      expect(body).toContain(amount);
      expect(body).toContain(`${lexicon["digest.catering.refund.failed_one"]} ${lexicon["digest.catering.refund.check_failed"]}`);
      expect(body).not.toContain(caveat);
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
        const noFigureKind = SUCCESS_KINDS.find(successKind => successKind === kind);
        const summaryKind = noFigureKind ? (`${noFigureKind}_no_figure` as const) : kind;
        const key = `digest.catering.refund.${summaryKind}_${count === 1 ? "one" : "other"}` as const;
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

  it("B3F-5 baseline receipt coverage stands alone at counts one and two", () => {
    const coverageLines = language === "en"
      ? ["1 refund was recorded without generating an automatic receipt. No follow-up is indicated by this count.",
        "2 refunds were recorded without generating automatic receipts. No follow-up is indicated by this count."]
      : ["Se registró 1 reembolso sin generar un recibo automático. Este recuento no indica que haya que hacer seguimiento.",
        "Se registraron 2 reembolsos sin generar recibos automáticos. Este recuento no indica que haya que hacer seguimiento."];
    for (const [index, line] of coverageLines.entries()) {
      for (const body of mail(language, live([shop({ issues: [{ kind: "baseline_receipt_coverage", count: index + 1 }] })]))) {
        expect(body).toContain(line);
        expect(body).not.toContain(noBaselineAction);
      }
    }
  });

  it("prints both disjoint turn-on backlog counts with follow-up only on the eligible line", () => {
    const backlog = language === "en"
      ? "50 refunds were recorded without generating automatic receipts. No follow-up is indicated by this count."
      : "Se registraron 50 reembolsos sin generar recibos automáticos. Este recuento no indica que haya que hacer seguimiento.";
    const eligible = language === "en"
      ? "1 successful refund requested in the app had no automatic receipt generated."
      : "No se generó un recibo automático para 1 reembolso completado que se solicitó en la aplicación.";
    for (const body of mail(language, live([shop({ issues: [
      { kind: "baseline_receipt", count: 1 },
      { kind: "baseline_receipt_coverage", count: 50 },
    ] })]))) {
      expect(body.split(backlog)).toHaveLength(2);
      expect(body.split(eligible)).toHaveLength(2);
      expect(body).toContain(noBaselineAction);
    }
  });

  const issuer = language === "en"
    ? "Before reimbursing, confirm the status of each refund with the person who issued it in Stripe."
    : "Antes de devolver el dinero, confirma el estado de cada reembolso con la persona que lo emitió en Stripe.";
  const checkRequests = language === "en"
    ? "Don't resubmit any request or pay anyone back another way. Ask someone with access to Stripe to check what happened to each request."
    : "No vuelvas a enviar ninguna solicitud ni devuelvas el dinero por otra vía. Pídele a alguien con acceso a Stripe que revise qué pasó con cada solicitud.";

  it.each([1, 2])("B3R-1 panel-off guidance distinguishes requests and refunds (count %i)", (count) => {
    const issues: CateringRefundIssueFact[] = CATERING_REFUND_ISSUE_KINDS.map(kind => ({ kind, count }));
    const affected = shop({ issues });
    const panel = /\bpanel\b/i;
    const requestSummaries = (["reserved_not_sent", "verification_unresolved"] as const).map((kind) =>
      translated(`digest.catering.refund.${kind}_${count === 1 ? "one" : "other"}`, count));
    const panelLines = cateringRefundLines(affected, language, null, ACTIVE, true);
    const offLines = cateringRefundLines(affected, language, null, ACTIVE, false);
    const actionLines = panelLines.filter(line => panel.test(line.text));
    expect(actionLines).toHaveLength(14);
    expect(offLines).toHaveLength(panelLines.length);
    panelLines.forEach((line, index) => {
      const requestSummary = requestSummaries.find(summary => line.text.startsWith(`${summary} `));
      if (requestSummary) expect(offLines[index]?.text).toBe(`${requestSummary} ${checkRequests}`);
      else if (panel.test(line.text)) expect(offLines[index]?.text).toContain(issuer);
      else expect(offLines[index]).toEqual(line);
    });
    for (const body of mail(language, live([affected], ACTIVE, false))) {
      expect(body).not.toMatch(panel);
      expect(body.split(issuer)).toHaveLength(13);
      expect(body.split(checkRequests)).toHaveLength(3);
      for (const summary of requestSummaries) expect(body).toContain(`${summary} ${checkRequests}`);
    }
    for (const body of mail(language, live([affected]))) {
      expect(body).toMatch(panel);
      expect(body).not.toContain(issuer);
      expect(body).not.toContain(checkRequests);
      for (const summary of requestSummaries) expect(body).toMatch(new RegExp(`${summary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} [^<\\n]*\\bpanel\\b`, "i"));
    }
  });

  it.each([1, 2])("B3F-4 duplicate and unsent actions lead with the hold (count %i)", (count) => {
    const actions = language === "en"
      ? {
          possible_duplicate: "Hold off on any further reimbursement for now. Check each refund's status in the refund panel.",
          reserved_not_sent: "Don't resubmit any request yet. Check each request's status in the refund panel.",
        }
      : {
          possible_duplicate: "Por ahora, no devuelvas más dinero de ninguna forma. Revisa el estado de cada reembolso en el panel de reembolsos.",
          reserved_not_sent: "No vuelvas a enviar ninguna solicitud por ahora. Revisa el estado de cada solicitud en el panel de reembolsos.",
        };
    const kinds = ["possible_duplicate", "reserved_not_sent"] as const;
    const affected = shop({ issues: kinds.map(kind => ({ kind, count })) });
    for (const body of mail(language, live([affected]))) {
      for (const kind of kinds) {
        const summary = translated(`digest.catering.refund.${kind}_${count === 1 ? "one" : "other"}`, count);
        if (language === "es" && kind === "possible_duplicate") {
          const at = body.indexOf(summary);
          expect(at).toBeGreaterThanOrEqual(0);
          const line = body.slice(at).split(/[\n<]/, 1)[0];
          expect(line).not.toContain("No hagas otro reembolso");
        }
        expect(body).toContain(`${summary} ${actions[kind]}`);
      }
      if (count === 2) expect(body).not.toMatch(/\b(the request|its status|la solicitud|su estado)\b/i);
      expect(body).not.toContain(dontRefund);
    }
    for (const body of mail(language, live([affected], ACTIVE, false))) {
      expect(body.split(issuer)).toHaveLength(2);
      const summary = translated(`digest.catering.refund.reserved_not_sent_${count === 1 ? "one" : "other"}`, count);
      expect(body).toContain(`${summary} ${checkRequests}`);
      expect(body).not.toContain(dontRefund);
      for (const kind of kinds) expect(body).not.toContain(actions[kind]);
    }
  });
});
