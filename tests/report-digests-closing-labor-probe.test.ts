import { expect, it, vi } from "vitest";
import { probeClosingLabor } from "../scripts/probe-labor-closing.mjs";

function fixture() {
  let time = 0;
  return {
    shops: [{ id: "id-a", code: "A" }, { id: "id-b", code: "B" }], dates: ["2026-10-07", "2026-10-08"],
    weekOf: () => "2026-10-04", clock: () => ++time,
    readWeek: vi.fn(async () => ({ wages: ["private rate"] })),
    readDay: vi.fn(async () => ({ closedEmployeeGuids: ["private guid"], closedShiftCount: 1, paidMinutes: null,
      corroborationFailures: 1, autoClockOutCount: 0 })),
    prove: vi.fn(({ minuteRows }: { minuteRows: ReadonlyMap<string, number> }) => ({ unverified: false, links: 0, wages: 0, conflicts: minuteRows.size, peopleWithTwoHourlyRates: minuteRows.size })),
  };
}

it("the probe emits only shop/date counts and read latency, sharing one week across shops and dates", async () => {
  const input = fixture();
  const result = await probeClosingLabor(input);
  expect(input.readWeek).toHaveBeenCalledTimes(1);
  expect(input.readDay).toHaveBeenCalledTimes(4);
  expect(input.prove.mock.calls[0]![0].minuteRows).toEqual(new Map([["private guid", 0]]));
  expect(result.rows).toEqual(input.dates.flatMap(day => input.shops.map(shop => ({
    day, shop: shop.code, daysPassingL3: 0, daysPassingL11: 0, entriesFailingCorroboration: 1, peopleWithTwoHourlyRates: 1,
  }))));
  expect(result.latency).toEqual({
    toastDay: { p50Ms: expect.any(Number), maxMs: expect.any(Number) },
    weekSource: { p50Ms: expect.any(Number), maxMs: expect.any(Number) },
  });
  expect(JSON.stringify(result)).not.toContain("private");
});

it("a failed Toast or wage read yields a failed probe rather than zero counts", async () => {
  for (const which of ["readDay", "readWeek"] as const) {
    const input = fixture();
    input[which].mockRejectedValueOnce(Error("unverified"));
    await expect(probeClosingLabor(input)).rejects.toThrow("unverified");
  }
});

it("counts incomplete days and withholding reasons while pricing only proved days", async () => {
  const input = fixture();
  const paidDay = {
    closedEmployeeGuids: ["private guid"], closedShiftCount: 1, paidMinutes: 60, autoClockOutCount: 0,
    corroborationFailures: 0, employeeMinutes: new Map([["private guid", 60]]), openEmployeeGuids: ["private open"],
  };
  const clear = { unverified: false, links: 0, wages: 0, conflicts: 0, peopleWithTwoHourlyRates: 0, roleSpecificOnly: 0 };
  const prove = vi.fn().mockReturnValue({ ...clear, roleSpecificOnly: 1 })
    .mockReturnValueOnce({ ...clear, links: 1, wages: 1, conflicts: 1 });
  const price = vi.fn()
    .mockResolvedValueOnce({ kind: "priced", cents: 1_800 })
    .mockResolvedValueOnce({ kind: "withheld", links: 0, wages: 0, conflicts: 0, unverified: true });
  const readRoster = vi.fn()
    .mockResolvedValueOnce({ size: 251, names: ["private first name"] })
    .mockResolvedValueOnce({ size: 204, names: null });
  const result = await probeClosingLabor({
    ...input, prove, readDay: vi.fn().mockResolvedValue(paidDay).mockResolvedValueOnce(null),
  }, { price, readRoster });
  const [day, nextDay] = input.dates;
  expect(result.diagnostics).toEqual([
    { shop: "A", day, populationUnverified: 1, daysPriced: 0, roleSpecificOnly: 0, withheldByReason: { links: 0, wages: 0, conflicts: 0, unverified: 1 } },
    { shop: "B", day, populationUnverified: 0, daysPriced: 0, roleSpecificOnly: 0, withheldByReason: { links: 1, wages: 1, conflicts: 1, unverified: 0 } },
    { shop: "A", day: nextDay, populationUnverified: 0, daysPriced: 1, roleSpecificOnly: 1, withheldByReason: { links: 0, wages: 0, conflicts: 0, unverified: 0 } },
    { shop: "B", day: nextDay, populationUnverified: 0, daysPriced: 0, roleSpecificOnly: 1, withheldByReason: { links: 0, wages: 0, conflicts: 0, unverified: 1 } },
  ]);
  expect(price.mock.calls.map(([shop, day, , minutes]) => [shop.code, day, minutes])).toEqual(
    input.shops.map((shop) => [shop.code, nextDay, paidDay.employeeMinutes]),
  );
  expect(readRoster.mock.calls).toEqual(input.shops.map((shop) => [shop, ["private open"]]));
  expect(result.rosters).toEqual([
    { shop: "A", rosterSize: 251, namesRequested: 1, namesReadable: true },
    { shop: "B", rosterSize: 204, namesRequested: 1, namesReadable: false },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/private|1800/);
});

it("reports names readability as unknown when no open-shift names were requested", async () => {
  const input = fixture();
  const result = await probeClosingLabor({
    ...input, readDay: async () => ({ ...await input.readDay(), openEmployeeGuids: [] }),
  }, { readRoster: async () => ({ size: 251, names: [] }) });
  expect(result.rosters).toEqual(input.shops.map(({ code }) => ({
    shop: code, rosterSize: 251, namesRequested: 0, namesReadable: null,
  })));
});

it("reports a transport failure with shop, date and stage and keeps the raw error private", async () => {
  const input = fixture();
  input.readDay.mockRejectedValueOnce(Error("private transport detail"));
  await expect(probeClosingLabor(input)).rejects.toThrow(
    /^Closing labor probe unverified for shop A on 2026-10-07 at toastDay\. No measurements published\.$/,
  );
});

it("skips shops without either Toast configuration or a shop code", async () => {
  const { classifyProbeShops } = await import("../scripts/probe-labor-closing.mjs");
  const connected = { id: "id-a", code: "A", toast_restaurant_guid: "private guid" };
  expect(classifyProbeShops([
    connected, { id: "id-b", code: "B", toast_restaurant_guid: null },
    { id: "id-c", code: "", toast_restaurant_guid: "private guid" },
  ])).toEqual({ shops: [connected], skipped: { noToast: ["B"], missingCode: 1 } });
});
