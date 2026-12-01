import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectClosingLaborDate, resolveClosingLaborNames } from "../lib/report-digests-closing-labor-source";
import { projectClosingLaborEntries, verifyClosingLaborHours } from "../lib/report-digests-closing-labor-shared";

const day = "2026-11-01";
const at = new Date("2026-11-02T05:30:00Z");
const active = { expired: () => false };
const signal = new AbortController().signal;
const shop = "fake-restaurant";
const employee = "fake-employee-a";
const otherEmployee = "fake-employee-b";

function entry(overrides: Record<string, unknown> = {}) {
  return {
    guid: "fake-entry-a",
    employeeReference: { guid: employee },
    businessDate: "20261101",
    inDate: "2026-11-01T10:00:00-05:00",
    outDate: "2026-11-01T11:00:00-05:00",
    regularHours: 1,
    overtimeHours: 0,
    breaks: [],
    autoClockedOut: false,
    deleted: false,
    ...overrides,
  };
}

function prove(rows: unknown[]) {
  const projected = projectClosingLaborEntries(rows, day);
  if (!projected) throw Error("test fixture could not establish a date population");
  return verifyClosingLaborHours(projected, at);
}

function auth(): Response {
  return Response.json({ token: { accessToken: "test-token", expiresIn: 300 } });
}

describe("Closing labor Toast evidence", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("TOAST_FIXTURES", "0");
    vi.stubEnv("TOAST_CLIENT_ID", "synthetic");
    vi.stubEnv("TOAST_CLIENT_SECRET", "synthetic");
    vi.stubEnv("TOAST_API_HOSTNAME", "https://toast.test");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("A malformed last open entry withholds that day’s roster, hours and dollars.", async () => {
    const open = entry({ guid: "fake-entry-b", outDate: null });
    for (const raw of [
      [entry(), { ...open, employeeReference: {} }],
      [entry(), { ...open, guid: entry().guid }],
      [entry(), { ...open, businessDate: "20261102" }],
      [entry(), { ...open, deleted: true }],
      [entry(), { ...open, inDate: "2026-02-30T21:00:00Z" }],
      [entry(), { ...open, deleted: undefined }],
      [entry(), { ...open, outDate: undefined }],
      [entry(), { ...open, outDate: "not-an-instant" }],
      [entry(), { ...open, autoClockedOut: true }],
      { data: [entry()] },
    ]) {
      expect(projectClosingLaborEntries(raw, day)).toBeNull();
    }
    const rows = Array.from({ length: 201 }, (_, n) => entry({ guid: "fake-entry-" + n }));
    expect(projectClosingLaborEntries(rows.slice(0, 200), day)).toHaveLength(200);
    expect(projectClosingLaborEntries(rows, day)).toBeNull();
    expect(prove([])).toMatchObject({ shiftCount: 0, paidMinutes: null });

    const fetch = vi.fn()
      .mockResolvedValueOnce(auth())
      .mockResolvedValueOnce(Response.json([entry()], { headers: { "Toast-Next-Page-Token": "fake-next" } }));
    vi.stubGlobal("fetch", fetch);
    expect(await inspectClosingLaborDate(shop, day, active, signal)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("An unchanged prior-day shift is included without a modification-window read.", async () => {
    const fallback = entry({
      inDate: "2026-11-01T01:30:00-0400",
      outDate: "2026-11-01T01:30:00-0500",
    });
    const overnight = entry({
      guid: "fake-entry-overnight",
      inDate: "2026-11-01T23:00:00-05:00",
      outDate: "2026-11-02T00:15:00-05:00",
      regularHours: 1.25,
    });
    const fetch = vi.fn().mockResolvedValueOnce(auth()).mockResolvedValueOnce(Response.json([fallback, overnight]));
    vi.stubGlobal("fetch", fetch);
    const observed = await inspectClosingLaborDate(shop, day, active, signal, () => at);
    expect(observed).toMatchObject({ paidMinutes: 135, observedAt: at, closedShiftCount: 2 });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://toast.test/authentication/v1/authentication/login",
      "https://toast.test/labor/v1/timeEntries?businessDate=20261101",
    ]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ headers: { "Toast-Restaurant-External-ID": shop }, signal });
    overnight.regularHours = 7;
    expect(observed?.paidMinutes).toBe(135);
  });

  it("The evidence projection discards hourlyWage, tips and sales.", () => {
    const unpaid = {
      inDate: "2026-11-01T10:15:00-05:00",
      outDate: "2026-11-01T10:30:00-05:00",
      paid: false,
      missed: false,
    };
    const raw = entry({
      employeeReference: { guid: employee, lastName: "synthetic private" },
      hourlyWage: 123,
      tips: 321,
      sales: 456,
      breaks: [{ ...unpaid, gratuities: 654 }],
      regularHours: 0.75,
    });
    const projected = projectClosingLaborEntries([raw], day);
    expect(projected).toEqual([entry({ regularHours: 0.75, breaks: [unpaid] })]);
    expect(Object.isFrozen(projected?.[0])).toBe(true);
    expect(Object.isFrozen(projected?.[0]?.breaks)).toBe(true);
    const zero = projectClosingLaborEntries([entry({ outDate: null, regularHours: 0 })], day);
    expect(zero?.[0]).toMatchObject({ outDate: null, regularHours: 0, autoClockedOut: false });
    const { overtimeHours: discarded, ...absentOt } = raw;
    expect(discarded).toBe(0);
    expect(projectClosingLaborEntries([absentOt], day)?.[0]).not.toHaveProperty("overtimeHours");
    expect(JSON.stringify(prove([raw]))).not.toMatch(/hourlyWage|tips|sales|gratuities/);
  });

  it("An incomplete employee response preserves the subtotal and shows the verified open-person count.", async () => {
    const thirdEmployee = "fake-employee-c";
    const first = { guid: employee, firstName: "Fake", chosenName: "Same Example" };
    const second = { guid: otherEmployee, firstName: "Same Example" };
    const third = { guid: thirdEmployee, firstName: "<Tag> Example" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(auth())
      .mockResolvedValueOnce(Response.json([first, second, { guid: thirdEmployee }]))
      .mockResolvedValueOnce(Response.json([first, second, third]))
      .mockResolvedValueOnce(Response.json([first, second, third, first]));
    vi.stubGlobal("fetch", fetch);
    const observed = prove([
      entry(),
      entry({ guid: "fake-open-a", inDate: "2026-11-01T12:00:00-05:00", outDate: null }),
      entry({ guid: "fake-open-b", outDate: null, employeeReference: { guid: otherEmployee } }),
      entry({ guid: "fake-open-c", outDate: null, employeeReference: { guid: thirdEmployee } }),
    ]);
    const names = () => resolveClosingLaborNames(shop, observed.openEmployeeGuids, active, signal);
    expect(await names()).toBeNull();
    expect(observed).toMatchObject({ paidMinutes: 60, openShiftCount: 3, openEmployeeGuids: [employee, otherEmployee, thirdEmployee] });
    expect(await names()).toEqual(["Same", "Same", "<Tag>"]);
    expect(await names()).toBeNull();
  });

  it("The closer’s earlier split shift counts and their open shift does not.", () => {
    const open = entry({ guid: "fake-open-a", inDate: "2026-11-01T15:00:00-05:00", outDate: null, regularHours: 0 });
    const openSalaried = entry({ guid: "fake-open-b", employeeReference: { guid: otherEmployee }, outDate: null, regularHours: 10 });
    const observed = prove([entry(), open, openSalaried]);
    expect(observed).toMatchObject({ paidMinutes: 60, openShiftCount: 2, closedShiftCount: 1 });
    expect([...observed.employeeMinutes]).toEqual([[employee, 60]]);
    expect(prove([open, openSalaried])).toMatchObject({ paidMinutes: null, closedShiftCount: 0 });
    expect(prove([entry()])).toMatchObject({ paidMinutes: 60, openShiftCount: 0 });
  });

  it("Names the requested employees on a roster over 200 rows, ignoring deleted and unrelated rows", async () => {
    const roster = Array.from({ length: 201 }, (_, n) => ({ guid: `fake-roster-${n}` }));
    const fetch = vi.fn().mockResolvedValueOnce(auth()).mockResolvedValueOnce(Response.json([
      ...roster, roster[0], { guid: "" }, { guid: employee, deleted: true }, { deleted: true },
      { guid: employee, firstName: "Ari Example" },
    ]));
    vi.stubGlobal("fetch", fetch);
    expect(await resolveClosingLaborNames(shop, [employee], active, signal)).toEqual(["Ari"]);
  });

  it("Follows employee roster tokens with the same deadline and checks for duplicates across pages", async () => {
    const less = { guid: employee, firstName: "Ari Example" };
    const more = { guid: otherEmployee, firstName: "Lex Example" };
    const firstPage = () => Response.json([less], { headers: { "Toast-Next-Page-Token": "fake+/=" } });
    const names = () => resolveClosingLaborNames(shop, [otherEmployee, employee], active, signal);
    const fetch = vi.fn().mockResolvedValueOnce(auth())
      .mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(Response.json([more]))
      .mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(Response.json([less, more]));
    vi.stubGlobal("fetch", fetch);
    expect(await names()).toEqual(["Lex", "Ari"]);
    expect(fetch.mock.calls[2]).toEqual([
      "https://toast.test/labor/v1/employees?pageToken=fake%2B%2F%3D", expect.objectContaining({ signal }),
    ]);
    expect(await names()).toBeNull();
  });

  it.each(["pages", "records", "deadline"] as const)("Withholds names at the roster %s bound", async (bound) => {
    let pages = 0;
    const staged = { expired: () => bound === "deadline" && pages > 0 };
    const fetch = vi.fn().mockResolvedValueOnce(auth()).mockImplementation(async () => {
      pages++;
      const person = { guid: employee, firstName: "Ari Example" };
      const rows = bound === "records"
        ? Array.from({ length: pages === 1 ? 2_500 : 2_501 }, (_, i) => pages === 1 && i === 0 ? person : { guid: `fake-${pages}-${i}` })
        : [person];
      if (bound === "records" && pages === 2) return Response.json(rows);
      return Response.json(rows, { headers: { "Toast-Next-Page-Token": `fake-next-${pages}` } });
    });
    vi.stubGlobal("fetch", fetch);
    expect(await resolveClosingLaborNames(shop, [employee], staged, signal)).toBeNull();
    expect(pages).toBe({ pages: 25, records: 2, deadline: 1 }[bound]);
  });

  it("Accepts exactly 5,000 records and a terminal 25th page", async () => {
    let pages = 0;
    const firstPage = Array.from({ length: 5_000 }, (_, n) =>
      n === 0 ? { guid: employee, firstName: "Ari Example" } : { guid: `fake-roster-${n}` });
    const fetch = vi.fn().mockResolvedValueOnce(auth()).mockImplementation(async () => {
      pages++;
      const rows = pages === 1 ? firstPage : [];
      return Response.json(rows, pages === 25 ? undefined : { headers: { "Toast-Next-Page-Token": `fake-next-${pages}` } });
    });
    vi.stubGlobal("fetch", fetch);
    expect(await resolveClosingLaborNames(shop, [employee], active, signal)).toEqual(["Ari"]);
    expect(pages).toBe(25);
  });

  it("One minute of discrepancy passes and more than one minute withholds.", () => {
    const unpaid = {
      inDate: "2026-11-01T10:15:00-05:00",
      outDate: "2026-11-01T10:25:00-05:00",
      paid: false,
      missed: false,
    };
    const paid = {
      inDate: "2026-11-01T10:25:00-05:00",
      outDate: "2026-11-01T10:35:00-05:00",
      paid: true,
      missed: false,
    };
    const missed = { paid: false, missed: true, inDate: null, outDate: null };
    const row = entry({ breaks: [unpaid, paid, missed], regularHours: 51 / 60 });
    expect(prove([row]).paidMinutes).toBe(51);
    expect(prove([{ ...row, regularHours: 51.001 / 60 }])).toMatchObject({
      paidMinutes: null, corroborationFailures: 1, unverifiedHoursCount: 1,
    });
    for (const fields of [
      { breaks: undefined },
      { breaks: [{ ...unpaid, missed: undefined }] },
      { breaks: [unpaid, { ...paid, inDate: unpaid.inDate }] },
      { breaks: [{ ...unpaid, outDate: "2026-11-01T11:01:00-05:00" }] },
      { overtimeHours: undefined },
      { autoClockedOut: undefined },
      { regularHours: -0.01 },
    ]) {
      expect(prove([{ ...row, ...fields }])).toMatchObject({
        paidMinutes: null, corroborationFailures: 0, unverifiedHoursCount: 1,
      });
    }
    expect(prove([{ ...row, autoClockedOut: true }])).toMatchObject({
      paidMinutes: null, autoClockOutCount: 1, closedEmployeeGuids: [employee],
    });
    expect(prove([entry({ regularHours: 60.4 / 60 }), entry({
      guid: "fake-entry-b", regularHours: 60.4 / 60,
      inDate: "2026-11-01T11:00:00-05:00", outDate: "2026-11-01T12:00:00-05:00",
    })])).toMatchObject({ paidMinutes: 120.8, employeeMinutes: new Map([[employee, 121]]) });
    const impossible = entry({
      inDate: "2026-11-01T00:00:00-04:00",
      outDate: "2026-11-02T00:00:00-05:00",
      regularHours: 25,
    });
    expect(prove([impossible])).toMatchObject({ paidMinutes: null, unverifiedHoursCount: 1 });
  });

  it("Overlapping shifts for one person withhold the subtotal.", () => {
    const overlapping = entry({
      guid: "fake-overlap", inDate: "2026-11-01T10:30:00-05:00", outDate: "2026-11-01T11:30:00-05:00",
    });
    expect(prove([entry(), overlapping])).toMatchObject({ paidMinutes: null, unverifiedHoursCount: 1 });
    expect(prove([entry(), { ...overlapping, outDate: null }])).toMatchObject({
      paidMinutes: null, unverifiedHoursCount: 1, openEmployeeGuids: [employee],
    });
    const open = { ...overlapping, outDate: null };
    const counted = prove([open, { ...open, guid: "fake-overlap-2" }]);
    expect(counted).toMatchObject({ openEmployeeGuids: [employee], openShiftCount: 2, paidMinutes: null });
    expect(prove([entry(), { ...overlapping, employeeReference: { guid: otherEmployee } }])).toMatchObject({
      paidMinutes: 120, unverifiedHoursCount: 0,
    });
  });

  it("A late page or token starts zero requests after cutoff.", async () => {
    let expired = true;
    const staged = { expired: () => expired };
    const fetch = vi.fn().mockImplementation(() => {
      throw Error("unexpected transport");
    });
    vi.stubGlobal("fetch", fetch);
    const read = () => inspectClosingLaborDate(shop, day, staged, signal, () => at);
    expect(await read()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    expired = false;
    fetch.mockImplementationOnce(async () => {
      expired = true;
      return auth();
    });
    expect(await read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);

    expired = false;
    fetch.mockImplementationOnce(async () => {
      expired = true;
      return new Response(null, { status: 401 });
    });
    expect(await read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);

    expired = false;
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    fetch.mockImplementationOnce(async () => {
      expired = true;
      return auth();
    });
    expect(await read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);

    expired = false;
    const lateJson = Response.json([entry()]);
    vi.spyOn(lateJson, "json").mockImplementationOnce(async () => {
      expired = true;
      return [entry()];
    });
    fetch.mockResolvedValueOnce(lateJson);
    expect(await read()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(fetch.mock.calls.every(([, options]) => options?.signal === signal)).toBe(true);
  });

  it("Fixture-mode data never certifies a live day.", async () => {
    vi.stubEnv("TOAST_FIXTURES", "1");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await inspectClosingLaborDate(shop, "2026-10-07", active, signal)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("Distinguishes a refused day population from a transport failure, without paging time entries", async () => {
    const { readClosingLaborDate } = await import("../lib/report-digests-closing-labor-source");
    const fetch = vi.fn().mockResolvedValueOnce(auth())
      .mockResolvedValueOnce(Response.json([entry()], { headers: { "Toast-Next-Page-Token": "fake-next" } }))
      .mockResolvedValueOnce(Response.json([entry({ businessDate: "20261102" })]))
      .mockRejectedValueOnce(Error("synthetic transport failure"));
    vi.stubGlobal("fetch", fetch);
    const read = () => readClosingLaborDate(shop, day, active, signal);
    expect(await read()).toEqual({ status: "population" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await read()).toEqual({ status: "population" });
    expect(await read()).toEqual({ status: "transport" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
