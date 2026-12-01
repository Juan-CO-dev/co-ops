import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { LABOR_BUILDER_VERSION } from "@/lib/facts/labor-config-shared";
import { buildLaborWeek } from "@/lib/facts/labor-week-shared";
import {
  priceClosingLaborFromSource,
  proveClosingLaborWages,
  readClosingLaborWeekSource,
} from "@/lib/report-digests-closing-labor-price";
import { M0345 } from "./helpers/fact-0338-parents";
import { A, ALICE, B, BOB, GMU, laborPlanDb, W } from "./helpers/labor-plan-fixture";

const DAY = "2026-10-05";
const EMPLOYEES = new Map([["test-employee-a", 120], ["test-employee-b", 61]]);
const signal = new AbortController().signal;
const stage = { signal, expired: () => false };
const input = { locationId: A, businessDate: DAY, minuteRows: EMPLOYEES, wageFallback: "dc_minimum" as const };
const genericWithholding = { kind: "withheld", links: 0, wages: 0, conflicts: 0, unverified: true };

function wage(account: number, cents: number, updates: Record<string, unknown> = {}) {
  return {
    user_id: account, wage_id: account, role_id: null, wage_type: "hourly", wage_cents: cents,
    effective_date: W, active: true, upcoming: false, seq: account, ...updates,
  };
}

function snapshot() {
  return {
    week_start: W,
    toast_links: [
      { location_id: A, employee_guid: "test-employee-a", user_id: ALICE },
      { location_id: A, employee_guid: "test-employee-b", user_id: BOB },
    ],
    user_links: [
      { linked_at_location_id: A, user_id: ALICE, sevenshifts_user_id: 100 },
      { linked_at_location_id: A, user_id: BOB, sevenshifts_user_id: 101 },
    ],
    wages: [wage(100, 1800), wage(101, 2100)],
  };
}

function rpcClient(read: (name: string, args: Record<string, unknown>) => unknown | Promise<unknown>) {
  const calls: { name: string; args: Record<string, unknown>; signal: AbortSignal }[] = [];
  const sb = {
    rpc(name: string, args: Record<string, unknown>) {
      return {
        retry(enabled: boolean) {
          expect(enabled).toBe(false);
          return {
            async abortSignal(signal: AbortSignal) {
              calls.push({ name, args, signal });
              return { data: await read(name, args), error: null };
            },
          };
        },
      };
    },
  } as unknown as SupabaseClient;
  return { sb, calls };
}

async function readAndPrice(week: unknown, priced: unknown = []) {
  const client = rpcClient((name) => name === "fact_labor_week_source" ? week : priced);
  const weekSource = await readClosingLaborWeekSource(client.sb, stage, W);
  const cost = await priceClosingLaborFromSource(client.sb, stage, { ...input, weekSource });
  return { ...client, weekSource, cost };
}

describe("closing labor wage evidence and straight-time cost", () => {
  it("Validates only the priced shop's links, accepting GUIDs that satisfy the database check", async () => {
    const base = snapshot();
    const guid = `  ${"é😀 ".repeat(20)}abc😀  `;
    const week = {
      ...base,
      toast_links: [
        { ...base.toast_links[0]!, employee_guid: guid }, base.toast_links[1]!,
        { location_id: B, employee_guid: "", user_id: "bad synthetic id" },
      ],
      user_links: [...base.user_links, { linked_at_location_id: B, user_id: BOB, sevenshifts_user_id: "bad id" }],
    };
    const { weekSource } = await readAndPrice(week);
    const priced = proveClosingLaborWages({ ...input, weekSource, minuteRows: new Map([[guid, 120], ["test-employee-b", 61]]) });
    expect(priced).toMatchObject({ unverified: false, links: 0, rows: [{ minutes: 120 }, { minutes: 61 }] });
    expect(proveClosingLaborWages({ ...input, weekSource, locationId: B })).toMatchObject({ unverified: true, rows: [] });
  });

  it("The closing pricer and fact builder pick the same rate for a person with only a role-specific wage", async () => {
    const week = { ...snapshot(), wages: [wage(100, 1800, { role_id: 2 })] };
    const { sb, calls } = rpcClient((name) => name === "fact_labor_week_source" ? week : [{
      location_id: A, week_start: W, days_planned: 1, hourly_minutes: 120,
      estimated_rate_minutes: 0, hourly_straight_cents: 3600,
    }]);
    const weekSource = await readClosingLaborWeekSource(sb, stage, W);
    const { quarters } = buildLaborWeek({
      weekStart: W, builtThrough: DAY, floorDay: W,
      days: [{ location_id: A, business_date: DAY, linked: true, evidence_run_id: null, settled: true }],
      locationLinks: [],
      userLinks: week.user_links.map((link) => ({ ...link, sevenshifts_user_id: String(link.sevenshifts_user_id) })),
      toastLinks: week.toast_links,
      punches: [],
      toastEntries: [{
        location_id: A, time_entry_guid: "test-shift", employee_guid: "test-employee-a", user_id: null,
        in_at: `${DAY}T14:00:00Z`, out_at: `${DAY}T16:00:00Z`, deleted: false,
      }],
      wages: [...weekSource!.wages], laborSettings: [], payrollShops: [],
    });
    const factRates = [...new Set(quarters.map((row) => row.rate_cents))];
    expect(factRates).toEqual([1800]);

    const roleOnlyInput = { ...input, weekSource, minuteRows: new Map([["test-employee-a", 120]]) };
    expect(await priceClosingLaborFromSource(sb, stage, roleOnlyInput)).toEqual({ kind: "priced", cents: 3600 });
    expect(calls[1]).toMatchObject({
      name: "fact_labor_cost_planned", args: { p_plan: { rows: [{ rate_cents: factRates[0] }] } },
    });
    expect(proveClosingLaborWages(roleOnlyInput).roleSpecificOnly).toBe(1);
  });

  it("The role-specific-only count excludes a future default wage and a person with no wage versions", async () => {
    const { weekSource } = await readAndPrice({
      ...snapshot(), wages: [wage(100, 1800, { role_id: 2 }),
        wage(100, 1800, { wage_id: 999, seq: 999, effective_date: "2026-10-06" })],
    });
    expect(proveClosingLaborWages({ ...input, weekSource }).roleSpecificOnly).toBe(0);
  });

  it("One zero-cent wage among priced people withholds dollars.", async () => {
    const week = { ...snapshot(), wages: [wage(100, 1800), wage(101, 0)] };
    const { cost, calls, sb, weekSource } = await readAndPrice(week);
    const expected = { kind: "withheld", links: 0, wages: 1, conflicts: 0, unverified: false };
    expect(cost).toEqual(expected);
    expect(await priceClosingLaborFromSource(sb, stage, {
      ...input, weekSource, minuteRows: new Map([["test-employee-a", 120], ["test-employee-b", 0]]),
    })).toEqual(expected);
    expect(calls.map((call) => call.name)).toEqual(["fact_labor_week_source"]);
  });

  it("One SQL snapshot supplies both same-shop links and every candidate wage.", async () => {
    const base = snapshot();
    const conflict = wage(101, 2101, { role_id: 2, wage_id: 999, seq: 999 });
    const { weekSource, cost, calls } = await readAndPrice({ ...base, wages: [...base.wages, conflict] });
    expect(calls).toEqual([{
      name: "fact_labor_week_source", args: { p_week_start: W, p_builder_version: LABOR_BUILDER_VERSION }, signal,
    }]);
    expect(cost).toEqual({ kind: "withheld", links: 0, wages: 0, conflicts: 1, unverified: false });
    expect(proveClosingLaborWages({ ...input, weekSource }).peopleWithTwoHourlyRates).toBe(1);

    const linkedElsewhere = { ...base, user_links: base.user_links.map((link) => ({ ...link, linked_at_location_id: B })) };
    expect((await readAndPrice(linkedElsewhere)).cost).toMatchObject({ links: 2, unverified: false });
    const ambiguous = { ...base, user_links: [...base.user_links, { ...base.user_links[0]!, sevenshifts_user_id: 102 }] };
    expect((await readAndPrice(ambiguous)).cost).toMatchObject({ links: 1, unverified: false });
    for (const incomplete of [
      '{"week_start":', { ...base, wages: undefined }, { ...base, week_start: DAY },
      { ...base, wages: [...base.wages, { ...conflict, seq: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...base, wages: [...base.wages, base.wages[0]] },
    ]) {
      expect((await readAndPrice(incomplete)).cost).toEqual(genericWithholding);
    }

    const dated = {
      ...base,
      wages: [wage(100, 1800, { effective_date: null }), wage(101, 2100),
        wage(101, 2030, { wage_id: 999, seq: 999, effective_date: "2026-10-06" })],
    };
    const datedSource = (await readAndPrice(dated)).weekSource;
    expect(proveClosingLaborWages({ ...input, weekSource: datedSource }).rows).toMatchObject([
      { rate_cents: 1800, rate_basis: "undated" }, { rate_cents: 2100, rate_basis: "known" },
    ]);
    expect(proveClosingLaborWages({ ...input, weekSource: datedSource, businessDate: "2026-10-06" }).rows)
      .toMatchObject([{ rate_cents: 1800 }, { rate_cents: 2030 }]);
    const futureOnly = { ...base, wages: [wage(100, 1800, { effective_date: "2026-10-06" }), wage(101, 2100)] };
    expect((await readAndPrice(futureOnly)).cost).toMatchObject({ wages: 1, unverified: false });
    const mixedClass = { ...base, wages: [...base.wages, { ...conflict, wage_type: "weekly_salary" }] };
    const mixed = await readAndPrice(mixedClass);
    expect(mixed.cost).toMatchObject({ conflicts: 1, unverified: false });
    expect(proveClosingLaborWages({ ...input, weekSource: mixed.weekSource }).peopleWithTwoHourlyRates).toBe(0);
  });

  it("A mixed salaried and hourly day sends only hourly rows to 0345.", async () => {
    const week = { ...snapshot(), wages: [wage(100, 1800), wage(101, 140000, { wage_type: "weekly_salary" })] };
    const row = { location_id: A, week_start: W, hourly_minutes: "120", days_planned: 1, estimated_rate_minutes: 0, hourly_straight_cents: "3600" };
    const { cost, calls } = await readAndPrice(week, [row]);
    expect(cost).toEqual({ kind: "priced", cents: 3600 });
    expect(calls[1]).toEqual({ name: "fact_labor_cost_planned", args: {
      p_location_id: A, p_from: DAY, p_to: DAY, p_wage_fallback: "dc_minimum", p_plan: {
        mask: [DAY], only: [DAY], rows: [{
          person_key: `u:${ALICE}`, business_date: DAY, minutes: 120, pay_class: "hourly",
          rate_cents: 1800, rate_basis: "known", carry_back_rate_cents: null,
        }],
      },
    }, signal });
    for (const invalid of [
      [], [row, row], [{ ...row, location_id: B }], [{ ...row, week_start: DAY }],
      [{ ...row, hourly_minutes: 121 }], [{ ...row, days_planned: 0 }], [{ ...row, estimated_rate_minutes: 1 }],
      [{ ...row, hourly_straight_cents: "0" }], [{ ...row, hourly_straight_cents: "9007199254740992" }],
    ]) {
      expect((await readAndPrice(week, invalid)).cost).toEqual(genericWithholding);
    }
  });

  it("An expired or failed pricing transport leaves only verified hours.", async () => {
    let expired = false;
    const timed = { signal, expired: () => expired };
    const { sb, calls } = rpcClient((name) => {
      if (name === "fact_labor_week_source") return snapshot();
      expired = true;
      throw new Error("Synthetic pricing transport failure");
    });
    const weekSource = await readClosingLaborWeekSource(sb, timed, W);
    expect(await priceClosingLaborFromSource(sb, timed, { ...input, weekSource })).toEqual(genericWithholding);
    expect(await priceClosingLaborFromSource(sb, timed, { ...input, weekSource })).toEqual(genericWithholding);
    expect(await readClosingLaborWeekSource(sb, timed, W)).toBeNull();
    expect(calls).toHaveLength(2);
  });
});

it("The provisional and fact pricers agree on straight cents for identical people, minutes and rates.", async () => {
  const { projectClosingLaborEntries, verifyClosingLaborHours } = await import("@/lib/report-digests-closing-labor-shared");
  const fixture = await laborPlanDb();
  try {
    await fixture.q(
      "insert into toast_employee_links(location_id, employee_guid, user_id, source) values($1, $2, $3, 'auto'), ($1, $4, $5, 'auto')",
      [A, "test-employee-a", ALICE, "test-manager", GMU],
    );
    await fixture.build(W);
    await fixture.db.exec(M0345);
    const day = "2026-10-06";
    const { sb, calls } = rpcClient(async (name, args) => {
      if (name === "fact_labor_week_source") {
        const [row] = await fixture.q<{ source: unknown }>(
          "select fact_labor_week_source($1, $2) source", [args.p_week_start, args.p_builder_version],
        );
        return row?.source;
      }
      if (name !== "fact_labor_cost_planned") throw new Error("Unexpected test RPC");
      const [row] = await fixture.q<{ result: unknown }>(
        "select jsonb_agg(to_jsonb(p)) result from fact_labor_cost_planned($1, $2, $3, $4, $5::jsonb) p",
        [args.p_location_id, args.p_from, args.p_to, args.p_wage_fallback, JSON.stringify(args.p_plan)],
      );
      return row?.result;
    });
    const weekSource = await readClosingLaborWeekSource(sb, stage, W);
    const raw = [
      ["test-first-shift", "2026-10-06T10:00:00Z", "2026-10-06T15:00:18Z", 300.3],
      ["test-second-shift", "2026-10-06T16:00:00Z", "2026-10-06T20:59:18Z", 299.3],
    ] as const;
    const entries = projectClosingLaborEntries(raw.map(([guid, inDate, outDate, minutes]) => ({
      guid, inDate, outDate, businessDate: "20261006", employeeReference: { guid: "test-employee-a" },
      autoClockedOut: false, deleted: false, regularHours: minutes / 60, overtimeHours: 0, breaks: [],
    })), day);
    expect(entries).not.toBeNull();
    const { employeeMinutes } = verifyClosingLaborHours(entries!, new Date("2026-10-07T00:00:00Z"));
    // Rounding each shift independently would produce 599 minutes.
    expect(employeeMinutes.get("test-employee-a")).toBe(600);
    const [fact] = await fixture.q<{ cents: string; minutes: string }>(
      "select hourly_straight_cents::text cents, hourly_minutes::text minutes from fact_labor_cost($1, $2, $2, $3)",
      [A, day, input.wageFallback],
    );
    expect(fact).toEqual({ cents: "20000", minutes: "600" });
    expect(await priceClosingLaborFromSource(sb, stage, {
      ...input, businessDate: day, minuteRows: employeeMinutes, weekSource,
    })).toEqual({ kind: "priced", cents: Number(fact?.cents) });
    expect(await priceClosingLaborFromSource(sb, stage, {
      ...input, businessDate: day, minuteRows: new Map([["test-manager", 120]]), weekSource,
    })).toEqual({ kind: "salary" });
    expect(calls.map((call) => call.name)).toEqual(["fact_labor_week_source", "fact_labor_cost_planned"]);
  } finally {
    await fixture.db.close();
  }
}, 240_000);
