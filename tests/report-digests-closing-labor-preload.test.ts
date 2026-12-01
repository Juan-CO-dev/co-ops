import { beforeEach, expect, it, vi } from "vitest";
import { createClosingLaborReader } from "@/lib/report-digests-closing-labor";
import { inspectClosingLaborDate, resolveClosingLaborNames } from "@/lib/report-digests-closing-labor-source";
import { priceClosingLaborFromSource, readClosingLaborWeekSource } from "@/lib/report-digests-closing-labor-price";
import { A, B, D, DM1, e2e, handLaborIO, type E2EOpts } from "./fixtures/digest-labor-e2e";

vi.mock("@/lib/report-digests-closing-labor-source", () => ({
  inspectClosingLaborDate: vi.fn(), resolveClosingLaborNames: vi.fn(),
}));
vi.mock("@/lib/report-digests-closing-labor-price", () => ({
  priceClosingLaborFromSource: vi.fn(), readClosingLaborWeekSource: vi.fn(),
}));

const dayRead = vi.mocked(inspectClosingLaborDate);
const price = vi.mocked(priceClosingLaborFromSource);
const week = vi.mocked(readClosingLaborWeekSource);
const never = () => new Promise<never>(() => {});
const example = {
  observedAt: new Date(D + "T23:00:00Z"), shiftCount: 2, openEmployeeGuids: ["a"], openShiftCount: 1,
  autoClockOutCount: 0, unverifiedHoursCount: 0, closedShiftCount: 1, closedEmployeeGuids: ["a"], paidMinutes: 240,
  employeeMinutes: new Map([["a", 240]]), corroborationFailures: 0,
};
beforeEach(() => {
  vi.resetAllMocks();
  dayRead.mockResolvedValue(example);
  vi.mocked(resolveClosingLaborNames).mockResolvedValue(["Person"]);
  week.mockResolvedValue({} as NonNullable<Awaited<ReturnType<typeof readClosingLaborWeekSource>>>);
  price.mockResolvedValue({ kind: "priced", cents: 7632 });
});

function makeRun(opts: Partial<E2EOpts> = {}) {
  return e2e({
    run: { kind: "closing" }, finalized: { [D]: [A] }, switchOn: true,
    dir: { who: ["gm-a", "moo"] },
    db: { respond: (r) => r.name === "locations" ? {
      rows: [{ id: r.filters["eq:id"], toast_restaurant_guid: r.filters["eq:id"] }],
    } : undefined },
    laborIO: (db, clock) => ({
      ...handLaborIO(db, clock), closing: createClosingLaborReader(() => db.client, "first_known"),
    }),
    ...opts,
  });
}

it("A two-day tick reads each shop-date once and F1 survives", async () => {
  const h = await makeRun({ run: { kind: "tick" }, finalized: { [DM1]: [A, B], [D]: [A, B] },
    dir: { who: ["gm-a", "gm-b", "own"] } }).run();
  const dates = dayRead.mock.calls.map(([guid, day]) => guid + "|" + day);
  expect(dates).toHaveLength(6);
  expect(new Set(dates).size).toBe(6);
  expect(week).toHaveBeenCalledTimes(1);
  for (const day of [DM1, D]) {
    expect(h.mail("unified", "own", undefined, day).text).toContain("Latest final day (");
    expect(h.mail("gm_shop", "gm-a", A, day).text).toContain("$76.32");
  }
});

it("A stalled yesterday read leaves today, F1 and the email available", async () => {
  dayRead.mockImplementation(async (_guid, day) => day === DM1 ? never() : example);
  const h = await makeRun().run();
  const m = h.mail("gm_shop", "gm-a", A);
  expect(m.text).toContain("$76.32");
  expect(m.text).toContain("Latest final day (");
  expect(h.db.named("business_report_labor_people")).toHaveLength(1);
  expect(m.at - 1_000_000).toBeLessThanOrEqual(20_000);
});

it("A throwing start loses only its provisional piece", async () => {
  const h = await makeRun({ laborIO: (db, clock) => ({
    ...handLaborIO(db, clock),
    closing: () => ({ key: "closing", capMs: 10_000, start() { throw Error("synthetic startup failure"); } }),
  }) }).run();
  const m = h.mail("gm_shop", "gm-a", A);
  expect(m.text).toContain("Toast shifts could not be verified.");
  expect(m.text).toContain("Latest final day (");
  expect(dayRead).not.toHaveBeenCalled();
});

it("a late wage response preserves accepted hours and starts zero pricing requests after cutoff", async () => {
  let finish: (() => void) | undefined;
  week.mockImplementation(() => new Promise((resolve) => {
    finish = () => resolve({} as NonNullable<Awaited<ReturnType<typeof readClosingLaborWeekSource>>>);
  }));
  const h = await makeRun().run();
  const m = h.mail("gm_shop", "gm-a", A);
  expect(m.text).toContain("Closed Toast shifts (all staff): 4");
  expect(m.text).toContain("Hourly staff cost is unavailable.");
  expect(m.text).toContain("Person");
  expect(finish).toBeTypeOf("function");
  finish!();
  await Promise.resolve();
  expect(price).not.toHaveBeenCalled();
});

it("Compose starts zero reads in either recipient order", async () => {
  async function collect(mooId: string) {
    vi.clearAllMocks();
    const counts = () => [dayRead.mock.calls.length, week.mock.calls.length, price.mock.calls.length,
      vi.mocked(resolveClosingLaborNames).mock.calls.length];
    const atSends: number[][] = [];
    const h = await makeRun({ dir: { who: ["gm-a", "moo"], mooId }, before: ({ io }) => {
      const send = io.sendEmail;
      io.sendEmail = (input) => { atSends.push(counts()); return send(input); };
    } }).run();
    expect(atSends).toHaveLength(2);
    for (const countsAtSend of atSends) expect(countsAtSend).toEqual(counts());
    const { text, html, subject, preheader } = h.mail("gm_shop", "gm-a", A);
    return { text, html, subject, preheader };
  }
  expect(await collect("aa-moo")).toEqual(await collect("zz-moo"));
});

it("a phase-0 writer still unsettled supplies no closing evidence", async () => {
  const h = await makeRun({ before: (x) => x.shop.mode(A, D, { source: "never" }) }).run();
  expect(dayRead).not.toHaveBeenCalled();
  expect(week).not.toHaveBeenCalled();
  expect(h.mail("gm_shop", "gm-a", A).text).toContain("Toast shifts could not be verified.");
});
