import { describe, expect, it } from "vitest";
import { formatDateLabel, formatTime } from "@/lib/i18n/format";
import type { Language } from "@/lib/i18n/types";
import { renderShopDigest, composeShopSections } from "@/lib/report-digests-compose";
import { projectClosingLaborEntries, verifyClosingLaborHours } from "@/lib/report-digests-closing-labor-shared";
import { laborBusinessAccess, type LaborMoneyStore, type SealedLaborValue } from "@/lib/report-digests-labor-shared";
import { addDays } from "@/lib/report-digests-shared";
import { laborSectionWithMoney, translator } from "@/lib/report-digests-v2-compose";
import { ok } from "@/lib/report-digests-v2-shared";
import { entryHours, summarizeLabor } from "@/lib/toast/labor-shared";
import { A, BASE, D, SHOP_A, labor, shopFacts } from "./fixtures/digest-staffing";
import { dayFigures, hourlyFacts, laborStore, ok as span, recipient, roleFacts } from "./fixtures/digest-labor";
import { preheaderOf } from "./fixtures/digest-labor-goldens/cases";

const PRIOR = addDays(D, -1);
const NEXT = addDays(D, 1);
const OBSERVED = `${NEXT}T03:30:00Z`;
const LATE = `${NEXT}T04:30:00Z`;
const NOW = { en: "Today so far", es: "Hoy hasta ahora" };
const BEFORE = { en: "Yesterday", es: "Ayer" };
const FINISHED = hourlyFacts({ latestFinalDay: span(addDays(PRIOR, -1), addDays(PRIOR, -1), dayFigures()) });
const LANGS = ["en", "es"] as const;
const holder = recipient("owner", [], { kind: "gm_shop", shops: [A] }, laborBusinessAccess("owner", null));

function sealed(over: Partial<SealedLaborValue> = {}): SealedLaborValue {
  return {
    observedAt: OBSERVED, state: "verified", automaticCount: 0, closedHours: 7.5,
    openPeople: 0, openShifts: 0, openNames: [],
    cost: { kind: "priced", cents: 12000 }, ...over,
  };
}

function setup(today: SealedLaborValue | null, yesterday: SealedLaborValue | null, closingToday = D,
  hourly = FINISHED, facts = shopFacts(SHOP_A, { labor: ok(labor()) })) {
  const store: LaborMoneyStore = {
    ...laborStore(hourly, roleFacts()),
    closingToday,
    closing: (_shop, day) => day === D ? today : yesterday,
  };
  return {
    store,
    mail: (language: Language, laborMoney = store) => renderShopDigest(facts, {
      language, baseUrl: BASE, viewer: holder.viewer, access: holder.access, laborMoney,
    }),
    drafts: (language: Language) => laborSectionWithMoney(
      { t: translator(language), language, baseUrl: BASE, locationId: A, day: D, viewer: holder.viewer },
      facts.v2!, store,
    ),
    labor: (language: Language, laborMoney = store) => composeShopSections(
      facts, language, BASE, false, holder.viewer, holder.access, laborMoney,
    ).find((section) => section.title === translator(language)("digest.v2.section.labor"))!,
  };
}


it("Renders every sealed state in both languages with its own qualification and count", () => {
  const withholding = (n: number, unverified: boolean): SealedLaborValue => sealed({
    cost: { kind: "withheld", links: n, wages: n, conflicts: n, unverified },
  });
  const opened = { openPeople: 1, openShifts: 2, openNames: ["Ari"] };
  type Key = Parameters<ReturnType<typeof translator>>[0];
  type Clause = [key: Key, params?: Record<string, string | number>];
  for (const language of LANGS) {
    const time = formatTime(OBSERVED, language);
    const priorTime = `${formatDateLabel(D, language)} · ${time}`;
    const t = translator(language);
    const cases: Array<{ today: SealedLaborValue; prior?: SealedLaborValue; unknown?: boolean; clauses: Clause[] }> = [
      { today: sealed({ state: "empty" }), clauses: [["digest.labor_money.closing.empty"]] },
      { today: sealed({ state: "no_closed", ...opened }), clauses: [
        ["digest.labor_money.closing.no_closed"],
        ["digest.labor_money.closing.named_open_other", { time, names: "Ari" }],
      ] },
      { today: sealed({ ...opened, openNames: null }), unknown: true, clauses: [
        ["digest.labor_money.closing.unnamed_open_one", { time }],
      ] },
      { today: sealed({ ...opened, openPeople: 2, openNames: null }), unknown: true, clauses: [
        ["digest.labor_money.closing.unnamed_open_other", { time, n: 2 }],
      ] },
      { today: sealed({ cost: { kind: "salary" } }), clauses: [["digest.labor_money.closing.salary"]] },
      { today: sealed({ ...opened, cost: { kind: "salary" } }), clauses: [["digest.labor_money.closing.closed_salary"]] },
      { today: withholding(1, false), unknown: true, clauses: [
        ["digest.labor_money.closing.cost_unavailable"], ["digest.labor_money.closing.links_one"],
        ["digest.labor_money.closing.wages_one"], ["digest.labor_money.closing.conflicts_one"],
      ] },
      { today: withholding(2, true), unknown: true, clauses: [
        ["digest.labor_money.closing.links_other", { n: 2 }], ["digest.labor_money.closing.wages_other", { n: 2 }],
        ["digest.labor_money.closing.conflicts_other", { n: 2 }], ["digest.labor_money.closing.pricing_unverified"],
      ] },
      { today: sealed(), prior: sealed({ ...opened }), clauses: [
        ["digest.labor_money.closing.previous_open_one", { time: priorTime }],
        ["digest.labor_money.closing.check_open_other"], ["digest.labor_money.closing.wait"],
      ] },
      { today: sealed(), clauses: [
        ["digest.labor_money.closing.all_hours", { hours: "7.5" }],
        ["digest.labor_money.closing.cost", { cost: "$120.00" }],
      ] },
    ];
    for (const { today, prior, clauses, unknown } of cases) {
      const run = setup(today, prior ?? sealed());
      const line = run.drafts(language).find((line) => line.label.startsWith(NOW[language]))!;
      expect(line.unknown).toBe(unknown ? true : undefined);
      const mail = run.mail(language);
      for (const body of [mail.html, mail.text]) {
        for (const [key, params] of clauses) expect(body, key).toContain(t(key, params));
      }
    }
  }
});

describe("provisional closing lines in the rendered Labor section", () => {
  it("Yesterday reports both automatic clock-outs and open shifts in English and Spanish", () => {
    const run = setup(sealed(), sealed({ state: "auto", automaticCount: 1, openPeople: 1, openShifts: 2 }));
    for (const language of LANGS) {
      const t = translator(language);
      const time = `${formatDateLabel(D, language)} · ${formatTime(OBSERVED, language)}`;
      const line = run.drafts(language).find(({ label }) => label.startsWith(BEFORE[language]))!;
      const clauses = [
        t("digest.labor_money.closing.auto_one", { n: 1 }),
        t("digest.labor_money.closing.previous_open_one", { time, n: 1 }),
        t("digest.labor_money.closing.check_open_other", { n: 2 }),
        t("digest.labor_money.closing.wait"),
      ];
      expect(line).toMatchObject({ tone: "info", unknown: true, text: clauses.join(" ") });
      const mail = run.mail(language);
      for (const body of [mail.html, mail.text]) {
        for (const clause of clauses) expect(body).toContain(clause);
      }
    }
  });

  it("A 00:30 ET confirmation uses absolute dates in English and Spanish", () => {
    const run = setup(sealed({ observedAt: LATE, openPeople: 1, openShifts: 1, openNames: ["Ari"] }), sealed(), NEXT);
    for (const language of LANGS) {
      const t = translator(language);
      const day = formatDateLabel(D, language), prior = formatDateLabel(PRIOR, language);
      const time = `${formatDateLabel(NEXT, language)} · ${formatTime(LATE, language)}`;
      const mail = run.mail(language);
      for (const body of [mail.text, mail.html]) {
        expect(body).toContain(t("digest.labor_money.closing.day", { date: day }));
        expect(body).toContain(t("digest.labor_money.closing.previous", { date: prior }));
        expect(body).toContain(t("digest.labor_money.closing.named_open_one", { time, names: "Ari" }));
        expect(body).not.toContain(NOW[language]);
        expect(body).not.toContain(BEFORE[language]);
      }
    }
  });

  it("An open closer adds no second to-do or unknown", () => {
    const run = setup(sealed({ openPeople: 1, openShifts: 1, openNames: ["<Ari>"] }), sealed(), D, FINISHED,
      shopFacts(SHOP_A, { labor: ok(labor({ openEntries: 1 })) }));
    const baseline = laborStore(FINISHED, roleFacts());
    for (const language of LANGS) {
      expect(run.labor(language).status).toEqual(run.labor(language, baseline).status);
      const mail = run.mail(language);
      const original = run.mail(language, baseline);
      expect(mail.subject).toBe(original.subject);
      expect(preheaderOf(mail.html)).toBe(preheaderOf(original.html));
      expect(mail.html).toContain("&lt;Ari&gt;");
      expect(mail.html).not.toContain("<Ari>");
      expect(mail.text).toContain("<Ari>");
      expect(run.drafts(language).find((line) => line.label.startsWith(NOW[language]))).toMatchObject({
        tone: "info", needs: "labor_hourly", href: null,
      });
    }
  });

  it("Yesterday is omitted when F1 names the same date", () => {
    for (const language of LANGS) {
      const opts = { latestFinalDay: span(PRIOR, PRIOR, dayFigures()) };
      const run = setup(sealed(), sealed(), D, hourlyFacts(opts));
      const mail = run.mail(language);
      for (const body of [mail.html, mail.text]) {
        expect(body).not.toContain(BEFORE[language]);
        expect(body).toContain(translator(language)("digest.labor_money.latest_label", { date: formatDateLabel(PRIOR, language) }));
      }
      for (const latestFinalDay of [{ kind: "updating" } as const, { kind: "none" } as const, span(addDays(PRIOR, -1), addDays(PRIOR, -1), dayFigures())]) {
        const keep = setup(sealed(), sealed(), D, hourlyFacts({ latestFinalDay }));
        expect(keep.drafts(language).some((line) => line.label.startsWith(BEFORE[language]))).toBe(true);
      }
    }
  });

  it("The six-line cap folds by job and who worked for a holder", () => {
    const run = setup(sealed(), sealed());
    const baseline = laborStore(FINISHED, roleFacts());
    for (const language of LANGS) {
      const labels = run.labor(language).lines.map((line) => line.label);
      const t = translator(language);
      expect(labels.some((label) => label.startsWith(NOW[language]))).toBe(true);
      expect(labels.some((label) => label.startsWith(BEFORE[language]))).toBe(true);
      expect(labels).not.toContain(t("digest.v2.labor.by_job_label"));
      expect(labels).not.toContain(t("digest.v2.labor.people_label"));
      const fold = run.labor(language).lines.at(-1)!;
      expect(fold.text).toContain(t("digest.v2.labor.by_job_label"));
      expect(fold.text).toContain(t("digest.v2.labor.people_label"));
      expect(run.labor(language, baseline).lines.map((line) => line.label)).toContain(t("digest.v2.labor.by_job_label"));
    }
  });

  it("An automatic clock-out withholds hours and cost and says so (D and D-1, en and es)", () => {
    const run = setup(sealed({ state: "auto", automaticCount: 1 }), sealed({ state: "auto", automaticCount: 2 }));
    for (const language of LANGS) {
      const t = translator(language);
      const mail = run.mail(language);
      for (const body of [mail.html, mail.text]) {
        expect(body).toContain(t("digest.labor_money.closing.auto_one"));
        expect(body).toContain(t("digest.labor_money.closing.auto_other", { n: 2 }));
      }
      for (const line of run.drafts(language).filter((line) => [NOW[language], BEFORE[language]].some((label) => line.label.startsWith(label)))) {
        expect(line).toMatchObject({ tone: "info", unknown: true });
        expect(line.text).not.toContain("7.5");
        expect(line.text).not.toContain("$120");
      }
    }
  });

  it("A store with closing support but no entry makes the unverified read visible", () => {
    const run = setup(null, null);
    for (const language of LANGS) {
      const mail = run.mail(language);
      const unavailable = translator(language)("digest.labor_money.closing.unverified");
      expect(mail.text).toContain(unavailable);
      expect(mail.html).toContain(unavailable);
      expect(run.drafts(language).filter((line) => line.text.includes(unavailable))).toHaveLength(2);
    }
  });

  it("Elapsed-time fallback appears only in the existing h clocked status.", () => {
    const run = setup(sealed(), sealed({ openShifts: 1, openPeople: 1, openNames: ["Ari"] }));
    for (const language of LANGS) {
      const t = translator(language);
      const mail = run.mail(language);
      for (const body of [mail.html, mail.text]) {
        expect(body).toContain(t("digest.labor_money.closing.incomplete"));
        expect(body).toContain(t("digest.labor_money.closing.closed_hours", { hours: "7.5" }));
        expect(body).toContain(t("digest.labor_money.closing.wait"));
      }
      expect(mail.text).not.toContain(t("digest.labor_money.closing.all_hours", { hours: "7.5" }));
      const entry = {
        guid: "elapsed-only", employeeReference: { guid: "synthetic-person" }, businessDate: D.replaceAll("-", ""),
        inDate: `${D}T14:00:00Z`, outDate: `${D}T22:00:00Z`, breaks: [], autoClockedOut: false, deleted: false,
      };
      const projected = projectClosingLaborEntries([entry], D);
      expect(projected).not.toBeNull();
      expect(verifyClosingLaborHours(projected!, new Date(OBSERVED)).paidMinutes).toBeNull();
      const clocked = summarizeLabor(D, [{
        employeeGuid: entry.employeeReference.guid, firstName: "Ari", jobName: "Line", businessDate: D,
        hours: entryHours(entry, entry.inDate, entry.outDate), overtimeHours: null, open: false,
      }], null);
      const elapsed = setup(sealed({ state: "paid_unverified", closedHours: null }), sealed(), D, FINISHED,
        shopFacts(SHOP_A, { labor: ok(clocked) }));
      for (const body of [elapsed.mail(language).html, elapsed.mail(language).text]) {
        expect(body).toContain(t("digest.v2.labor.total", { hours: "8" }));
        expect(body).toContain(t("digest.labor_money.closing.paid_unverified"));
        expect(body).not.toContain(t("digest.labor_money.closing.closed_hours", { hours: "8" }));
      }
    }
  });
});
