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
