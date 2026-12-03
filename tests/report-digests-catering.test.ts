import { describe, expect, it } from "vitest";
import {
  composeCateringSections,
  renderCateringDigest,
  summarizeCateringShop,
  type CateringFacts,
  type CateringLeadFact,
} from "@/lib/report-digests-compose";

const BASE = "https://ops.example.com";
// Real shop ids are UUIDs: the pipeline day filter only links a shop id the page accepts (fix round 1, A6).
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TODAY = "2026-10-07";
const YESTERDAY = "2026-10-06";
const TOMORROW = "2026-10-08";
const shops = [{ id: A, name: "Shop A" }, { id: B, name: "Shop B" }];

let n = 0;
function lead(over: Partial<CateringLeadFact>): CateringLeadFact {
  n += 1;
  return {
    id: `lead-${n}`, contactName: `Contact ${n}`, company: null, eventDate: null, timeWindow: null, headcount: null,
    stage: "inquiry", leadSource: "phone", locationId: A, createdDay: "2026-09-01", followUpDate: null, externalRef: null,
    isDelivery: false, valueCents: 0, dueCents: 0, prep: null, ...over,
  };
}
const empty = (leads: CateringLeadFact[] = []): CateringFacts =>
  ({ today: TODAY, leads, lostYesterdayIds: [], quotesSentYesterday: [], openQuotes: [], refundsYesterday: [] });

describe("summary math (0195 split: completed vs confirmed)", () => {
  it("yesterday's orders split completed (earned) from confirmed/out (not yet completed)", () => {
    const f = empty([
      lead({ eventDate: YESTERDAY, stage: "completed", valueCents: 50000, headcount: 20 }),
      lead({ eventDate: YESTERDAY, stage: "out", valueCents: 30000, headcount: 10 }),
      lead({ eventDate: YESTERDAY, stage: "confirmed", valueCents: 12000 }),
      lead({ eventDate: YESTERDAY, stage: "lost", valueCents: 99999 }),
      lead({ eventDate: YESTERDAY, stage: "completed", valueCents: 7000, locationId: B }),
      lead({ eventDate: TODAY, stage: "confirmed" }),
      lead({ eventDate: TODAY, stage: "inquiry" }),
      lead({ eventDate: TOMORROW, stage: "out" }),
    ]);
    expect(summarizeCateringShop(f, A)).toEqual({
      locationId: A, ran: 3, guests: 30, completedCents: 50000, confirmedCents: 42000, today: 1, tomorrow: 1,
    });
    expect(summarizeCateringShop(f, B)).toMatchObject({ ran: 1, completedCents: 7000, confirmedCents: 0, guests: null });
  });

  it("an empty day is zeros, not a gap", () => {
    expect(summarizeCateringShop(empty(), A)).toEqual({ locationId: A, ran: 0, guests: null, completedCents: 0, confirmedCents: 0, today: 0, tomorrow: 0 });
  });
});

describe("composed sections", () => {
  const texts = (f: CateringFacts, lang: "en" | "es" = "en") =>
    composeCateringSections(f, { locations: shops, includeUnassigned: true }, lang, BASE).map((s) => [s.title, s.lines.map((l) => `${l.tone}|${l.label}|${l.text}|${l.href}`)] as const);

  it("a closed day says so explicitly, per shop: No catering yesterday / Nothing booked today", () => {
    const out = texts(empty());
    expect(out.map(([title]) => title)).toEqual([
      "Shop A · Yesterday (Tue, Oct 6)", "Shop A · Today (Wed, Oct 7)", "Shop A · Early tomorrow (Thu, Oct 8)", "Shop A · Needs action",
      "Shop B · Yesterday (Tue, Oct 6)", "Shop B · Today (Wed, Oct 7)", "Shop B · Early tomorrow (Thu, Oct 8)", "Shop B · Needs action",
    ]);
    // Digests round 3 (PR 1b): inquiries open the stage board; an empty day opens the board filtered to that
    // day's booked orders at the shop; "Needs action" with no follow-up due opens the stage board.
    expect(out[0]![1]).toEqual([
      `info|Yesterday|No catering yesterday|${BASE}/catering/pipeline`,
      `info|Inquiries|No new inquiries|${BASE}/catering/pipeline#pipeline-stages`,
    ]);
    expect(out[1]![1]).toEqual([`info|Today|Nothing booked today|${BASE}/catering/pipeline?day=${TODAY}&location=${A}&view=booked`]);
    expect(out[2]![1]).toEqual([`info|Tomorrow|Nothing booked tomorrow|${BASE}/catering/pipeline?day=${TOMORROW}&location=${A}&view=booked`]);
    expect(out[3]![1]).toEqual([`ok|Needs action|Nothing needs action|${BASE}/catering/pipeline#pipeline-stages`]);
  });

  it("Spanish recipients get the Spanish empty states", () => {
    const out = texts(empty(), "es");
    expect(out[0]![1][0]).toContain("Ayer no hubo catering");
    expect(out[1]![1][0]).toContain("Nada reservado para hoy");
  });

  it("yesterday: summary, per-order status, lost, inquiries by source, ezCater/Toast lines, quotes, refunds, overdue follow-ups", () => {
    const done = lead({ contactName: "Ana", eventDate: YESTERDAY, stage: "completed", valueCents: 50000, headcount: 20, timeWindow: "11:30" });
    const notDone = lead({ contactName: "Bo Li", company: "Acme", eventDate: YESTERDAY, stage: "out", valueCents: 30000 });
    const lost = lead({ contactName: "Cy", stage: "lost" });
    const ez = lead({ contactName: "Dee", leadSource: "ezcater", externalRef: "EZ-77", createdDay: YESTERDAY, stage: "confirmed", eventDate: TOMORROW });
    const web = lead({ contactName: "Eve", leadSource: "portal", createdDay: YESTERDAY, followUpDate: "2026-10-01", stage: "quote_sent" });
    const f: CateringFacts = {
      ...empty([done, notDone, lost, ez, web]), lostYesterdayIds: [lost.id],
      quotesSentYesterday: [{ id: "q1", locationId: A, totalCents: 25000 }, { id: "q2", locationId: B, totalCents: 1 }],
      refundsYesterday: [{ locationId: A, amountCents: 4000 }],
    };
    const y = texts(f)[0]![1];
    // Fix round 1 (F9): the issues first (the composer's order among them), then the routine lines.
    expect(y[0]).toBe(`issue|Yesterday|2 orders ran · 20 guests · completed $500.00 · confirmed, not completed $300.00|${BASE}/catering/pipeline`);
    expect(y[1]).toBe(`issue|Bo Li (Acme)|time not set · size not set · $300.00 · Not marked completed|${BASE}/catering/pipeline?lead=${notDone.id}#lead-${notDone.id}`);
    expect(y[2]).toBe(`issue|Cy|Lost / cancelled|${BASE}/catering/pipeline?lead=${lost.id}#lead-${lost.id}`);
    expect(y[3]).toBe(`issue|Issues|1 refund ($40.00)|${BASE}/catering/pipeline`);
    expect(y[4]).toBe(`issue|Issues|1 follow-up overdue|${BASE}/catering/pipeline#follow-ups`);
    expect(y[5]).toBe(`ok|Ana|11:30 AM · 20 guests · $500.00 · Fulfilled|${BASE}/catering/pipeline?lead=${done.id}#lead-${done.id}`);
    expect(y[6]).toBe(`info|Inquiries|2 new (EZCater 1, Online portal 1)|${BASE}/catering/pipeline#pipeline-stages`);
    expect(y[7]).toBe(`info|Quotes|1 quote sent ($250.00)|${BASE}/catering/quotes?quote=q1`);
    expect(y[8]).toBe(`info|EZCater|Order: Dee|${BASE}/catering/pipeline?lead=${ez.id}#lead-${ez.id}`);
  });

  it("today and early tomorrow: time, size, pickup/delivery, prep load; then what needs action", () => {
    const f: CateringFacts = {
      ...empty([
        lead({ id: "late", contactName: "Late", eventDate: TODAY, stage: "confirmed", timeWindow: "17:00", headcount: 40, isDelivery: true, prep: [
          { needDate: TODAY, name: "Chicken salad", nameEs: "Ensalada de pollo", qty: 3.5, unit: "qt", portion: null },
          { needDate: TODAY, name: "Turkey", nameEs: null, qty: 12, unit: null, portion: "whole" },
        ] }),
        lead({ id: "early", contactName: "Early", eventDate: TODAY, stage: "out", timeWindow: "08:00", headcount: 12, dueCents: 15000 }),
        lead({ id: "tmrw", contactName: "Tmrw", eventDate: TOMORROW, stage: "confirmed", headcount: 25, isDelivery: true }),
        lead({ id: "maybe", contactName: "Maybe", eventDate: TOMORROW, stage: "quote_sent" }),
        lead({ contactName: "Far", eventDate: "2026-10-20", stage: "inquiry" }),
      ]),
      openQuotes: [{ id: "q", locationId: A }, { id: "q2", locationId: A }],
    };
    const out = texts(f);
    expect(out[1]![1]).toEqual([
      `info|Early|ready by 8:00 AM · 12 guests · Pickup|${BASE}/catering/pipeline?lead=early#lead-early`,
      `info|Late|ready by 5:00 PM · 40 guests · Delivery · prep for Wed, Oct 7: 3.5 qt Chicken salad, 12 × Turkey (whole)|${BASE}/catering/pipeline?lead=late#lead-late`,
      // The "no prep" footnote opens that day's section on Prep demand for the shop (live).
      `info|Today|1 order has no prep ledger yet|${BASE}/admin/catering/prep-demand?location=${A}&tab=prep#prep-day-${TODAY}`,
    ]);
    expect(out[2]![1]).toEqual([`info|Tmrw|time not set · 25 guests · Delivery|${BASE}/catering/pipeline?lead=tmrw#lead-tmrw`, `info|Tomorrow|1 order has no prep ledger yet|${BASE}/admin/catering/prep-demand?location=${A}&tab=prep#prep-day-${TOMORROW}`]);
    expect(out[3]![1]).toEqual([
      `issue|Maybe|Unconfirmed (Thu, Oct 8)|${BASE}/catering/pipeline?lead=maybe#lead-maybe`,
      `issue|Early|Unpaid $150.00 (Wed, Oct 7)|${BASE}/catering/pipeline?lead=early#lead-early`,
      `info|Quotes|2 open quotes awaiting the customer|${BASE}/catering/quotes`,
    ]);
  });

  it("leads with no shop show only to all-shop recipients", () => {
    const f = empty([lead({ locationId: null, eventDate: TODAY, stage: "confirmed", contactName: "Nowhere" })]);
    const all = composeCateringSections(f, { locations: shops, includeUnassigned: true }, "en", BASE);
    const scoped = composeCateringSections(f, { locations: [shops[0]!], includeUnassigned: false }, "en", BASE);
    expect(all.some((s) => s.title.startsWith("No shop set"))).toBe(true);
    expect(scoped.some((s) => s.title.startsWith("No shop set"))).toBe(false);
    expect(scoped).toHaveLength(4);
  });

  it("a GM's digest covers only their shop", () => {
    const f = empty([lead({ locationId: B, eventDate: TODAY, stage: "confirmed", contactName: "OtherShop" })]);
    const mail = renderCateringDigest(f, { locations: [shops[0]!], includeUnassigned: false }, { language: "en", baseUrl: BASE });
    expect(mail.text).not.toContain("OtherShop");
    expect(mail.text).toContain("Nothing booked today");
    expect(mail.subject).toBe("Catering — Wed, Oct 7: 0 yesterday, 0 today");
  });
});

describe("P2 (Astra): the outlook shows the prep LOAD — quantities, units, demand dates", () => {
  it("one row needing 100 is not the same as one needing 1; dates group; Spanish names and portions", () => {
    const f = empty([lead({
      contactName: "Big", eventDate: TOMORROW, stage: "confirmed", prep: [
        { needDate: TODAY, name: "Chicken salad", nameEs: "Ensalada de pollo", qty: 100, unit: "qt", portion: null },
        { needDate: TOMORROW, name: "Turkey", nameEs: null, qty: 1, unit: null, portion: "half" },
      ],
    })]);
    const en = composeCateringSections(f, { locations: [shops[0]!], includeUnassigned: false }, "en", BASE)[2]!.lines[0]!.text;
    expect(en).toBe("time not set · size not set · Pickup · prep for Wed, Oct 7: 100 qt Chicken salad · prep for Thu, Oct 8: 1 × Turkey (half)");
    const es = composeCateringSections(f, { locations: [shops[0]!], includeUnassigned: false }, "es", BASE)[2]!.lines[0]!.text;
    expect(es).toContain("100 qt Ensalada de pollo");
    expect(es).toContain("1 × Turkey (media)");
  });

  it("more than five lines per date are summarised, never dropped silently (plan §2.6: 5 items, then +N)", () => {
    const prep = Array.from({ length: 8 }, (_, i) => ({ needDate: TODAY, name: `Item ${i}`, nameEs: null, qty: i + 1, unit: "ea", portion: null }));
    const f = empty([lead({ contactName: "Many", eventDate: TODAY, stage: "confirmed", prep })]);
    const text = composeCateringSections(f, { locations: [shops[0]!], includeUnassigned: false }, "en", BASE)[1]!.lines[0]!.text;
    expect(text).toContain("prep for Wed, Oct 7: 1 ea Item 0, 2 ea Item 1, 3 ea Item 2, 4 ea Item 3, 5 ea Item 4, +3 more");
    expect(text).not.toContain("Item 5");
  });

  // Digest round 3 polish (1a F7): ONE 5-item budget for the whole order line, across every prep date — the budget
  // used to restart for each date, so a three-date order printed up to 15 items with no "+N".
  const DAY3 = "2026-10-09";
  const threeDates = (perDate: number) => [DAY3, TOMORROW, TODAY].flatMap((d) =>
    Array.from({ length: perDate }, (_, i) => ({ needDate: d, name: `${d.slice(-2)}-${i}`, nameEs: null, qty: 1, unit: "ea", portion: null })));
  const todayLine = (prep: ReturnType<typeof threeDates>, lang: "en" | "es" = "en") =>
    composeCateringSections(empty([lead({ contactName: "Many", eventDate: TODAY, stage: "confirmed", prep })]), { locations: [shops[0]!], includeUnassigned: false }, lang, BASE)[1]!.lines[0]!.text;

  it("three prep dates × 3 items: 5 items across the first two dates (date order), then ONE '+4 more'; the third date is not named", () => {
    const text = todayLine(threeDates(3));
    // P3 sweep 1 (item C): a multi-date order sets the "+N" apart with " · ", so it never reads as the last date's.
    expect(text).toContain("prep for Wed, Oct 7: 1 ea 07-0, 1 ea 07-1, 1 ea 07-2 · prep for Thu, Oct 8: 1 ea 08-0, 1 ea 08-1 · +4 more");
    expect(text).not.toContain("08-2");
    expect(text).not.toContain("Oct 9");
    expect(text.match(/ ea /g)).toHaveLength(5);
    expect(text.match(/more/g)).toHaveLength(1);
  });

  it("three prep dates × 1 item (under the budget): every date, every item, no '+N'", () => {
    const text = todayLine(threeDates(1));
    expect(text).toContain("prep for Wed, Oct 7: 1 ea 07-0 · prep for Thu, Oct 8: 1 ea 08-0 · prep for Fri, Oct 9: 1 ea 09-0");
    expect(text).not.toContain("more");
  });

  it("exactly 5 items across three dates: all of them, no '+N'; Spanish '+N más' when over", () => {
    const five = threeDates(2).slice(0, 5); // 09 ×2, 08 ×2, 07 ×1
    const text = todayLine(five);
    expect(text.match(/ ea /g)).toHaveLength(5);
    expect(text).not.toContain("more");
    expect(todayLine(threeDates(3), "es")).toMatch(/ · \+4 más$/);
  });

  it("P3 sweep 1 (item C): a multi-date order whose FIRST date fills the budget still sets the '+N' apart; the second date is not named", () => {
    const prep = [
      ...Array.from({ length: 8 }, (_, i) => ({ needDate: TODAY, name: `07-${i}`, nameEs: null, qty: 1, unit: "ea", portion: null })),
      { needDate: TOMORROW, name: "08-0", nameEs: null, qty: 1, unit: "ea", portion: null },
    ];
    const text = todayLine(prep);
    expect(text).toMatch(/prep for Wed, Oct 7: 1 ea 07-0, 1 ea 07-1, 1 ea 07-2, 1 ea 07-3, 1 ea 07-4 · \+4 more$/);
    expect(text).not.toContain("Oct 8");
    expect(text).not.toContain(", +4 more");
    expect(todayLine(prep, "es")).toMatch(/ · \+4 más$/);
  });

  it("P3 sweep 1 (item C): a single-date order keeps ', +N more' byte for byte", () => {
    const prep = Array.from({ length: 7 }, (_, i) => ({ needDate: TODAY, name: `07-${i}`, nameEs: null, qty: 1, unit: "ea", portion: null }));
    expect(todayLine(prep)).toMatch(/: 1 ea 07-0, 1 ea 07-1, 1 ea 07-2, 1 ea 07-3, 1 ea 07-4, \+2 more$/);
    expect(todayLine(prep, "es")).toMatch(/, \+2 más$/);
  });
});
