// CC's read-only switch-decision probe. Run from the checkout with the intended read credentials in the environment:
// node --conditions=react-server --import tsx scripts/probe-labor-closing.mjs
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

function latency(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50Ms: sorted[Math.ceil(sorted.length / 2) - 1], maxMs: sorted.at(-1) };
}

class ProbeTransportError extends Error {
  constructor(shop, day, stage) {
    super(`Closing labor probe unverified for shop ${shop} on ${day} at ${stage}. No measurements published.`);
  }
}

export function classifyProbeShops(locations) {
  const shops = [];
  const skipped = { noToast: [], missingCode: 0 };
  for (const shop of locations) {
    if (!shop.code?.trim()) skipped.missingCode++;
    else if (!shop.toast_restaurant_guid?.trim()) skipped.noToast.push(shop.code);
    else shops.push(shop);
  }
  return { shops, skipped };
}

/** @typedef {{ id: string, code: string }} ProbeShop */
/** @typedef {import("../lib/report-digests-closing-labor-price").ClosingLaborWeekSource} WeekSource */
/** @typedef {import("../lib/report-digests-labor-shared").ClosingLaborCost} LaborCost */
/**
 * @param {{
 *   price?: (shop: ProbeShop, day: string, weekSource: WeekSource | null, minutes: ReadonlyMap<string, number>) => Promise<LaborCost>,
 *   readRoster?: (shop: ProbeShop, employeeGuids: string[]) => Promise<{ size: number, names: readonly string[] | null } | null>,
 * }} [checks]
 */
export async function probeClosingLabor(input, checks = {}) {
  const { shops, dates, weekOf, readWeek, readDay, prove, clock = performance.now.bind(performance) } = input;
  const { price, readRoster } = checks;
  const weeks = new Map();
  const weekMs = [];
  const dayMs = [];
  const rows = [];
  const diagnostics = [];
  const rosters = [];
  const openEmployees = new Map(shops.map((shop) => [shop.id, new Set()]));
  async function observe(shop, day, stage, read, samples = undefined) {
    try {
      const start = clock();
      const result = await read();
      samples?.push(Math.round(clock() - start));
      return result;
    } catch {
      throw new ProbeTransportError(shop.code, day, stage);
    }
  }
  for (const day of dates) {
    const weekStart = weekOf(day);
    for (const shop of shops) {
      if (!weeks.has(weekStart)) weeks.set(weekStart, observe(shop, day, "weekSource", () => readWeek(weekStart), weekMs));
      const [weekSource, evidence] = await Promise.all([
        weeks.get(weekStart), observe(shop, day, "toastDay", () => readDay(shop, day), dayMs),
      ]);
      const diagnostic = {
        shop: shop.code, day, populationUnverified: 0, daysPriced: 0, roleSpecificOnly: 0,
        withheldByReason: { links: 0, wages: 0, conflicts: 0, unverified: 0 },
      };
      diagnostics.push(diagnostic);
      if (evidence === null) {
        diagnostic.populationUnverified = 1;
        diagnostic.withheldByReason.unverified = 1;
        continue;
      }
      if (readRoster) {
        for (const guid of evidence.openEmployeeGuids) openEmployees.get(shop.id).add(guid);
      }
      // A zero-minute wage check can classify closed contributors even when their hours are unverified.
      const minuteRows = new Map(evidence.closedEmployeeGuids.map((guid) => [guid, 0]));
      const wages = prove({ locationId: shop.id, businessDate: day, minuteRows, weekSource });
      const l3 = evidence.closedShiftCount > 0 && evidence.paidMinutes !== null && evidence.autoClockOutCount === 0;
      const l11 = minuteRows.size > 0 && !wages.unverified && wages.links + wages.wages + wages.conflicts === 0;
      const cost = price && l3 && l11
        ? await observe(shop, day, "price", () => price(shop, day, weekSource, evidence.employeeMinutes))
        : null;
      diagnostic.daysPriced = Number(cost?.kind === "priced");
      diagnostic.roleSpecificOnly = wages.roleSpecificOnly ?? 0;
      diagnostic.withheldByReason = {
        links: wages.links, wages: wages.wages, conflicts: wages.conflicts,
        unverified: Number(wages.unverified || (evidence.closedShiftCount > 0 && !l3) || (cost?.kind === "withheld" && cost.unverified)),
      };
      rows.push({
        shop: shop.code, day,
        daysPassingL3: Number(l3),
        daysPassingL11: Number(l11),
        entriesFailingCorroboration: evidence.corroborationFailures,
        peopleWithTwoHourlyRates: wages.peopleWithTwoHourlyRates,
      });
    }
  }
  if (readRoster) {
    for (const shop of shops) {
      const guids = [...openEmployees.get(shop.id)];
      const roster = await observe(shop, dates.at(-1), "toastRoster", () => readRoster(shop, guids));
      rosters.push({
        shop: shop.code, rosterSize: roster?.size ?? null, namesRequested: guids.length,
        namesReadable: guids.length === 0 ? null : roster !== null && roster.names !== null,
      });
    }
  }
  return { rows, diagnostics, rosters, latency: { weekSource: latency(weekMs), toastDay: latency(dayMs) } };
}

async function withReadStage(read) {
  const deadlineAt = performance.now() + 30_000;
  const signal = AbortSignal.timeout(30_000);
  let failed = false;
  const stage = { signal, deadlineAt, expired: () => signal.aborted || performance.now() >= deadlineAt,
    onTransportFailure: () => { failed = true; } };
  const result = await read(stage);
  if (failed) throw Error("RPC transport");
  return result;
}

async function main() {
  const require = createRequire(import.meta.url);
  const { getServiceRoleClient } = require("../lib/supabase-server.ts");
  const { toastConfigured } = require("../lib/toast/client.ts");
  const { readClosingLaborDate, readClosingLaborRoster } = require("../lib/report-digests-closing-labor-source.ts");
  const { priceClosingLaborFromSource, proveClosingLaborWages, readClosingLaborWeekSource } = require("../lib/report-digests-closing-labor-price.ts");
  const { laborWageFallback } = require("../lib/facts/labor-config-shared.ts");
  const { payrollWeekStart } = require("../lib/business-report-shared.ts");
  const { addDays, etClock } = require("../lib/report-digests-shared.ts");
  if (!toastConfigured() || process.env.TOAST_FIXTURES === "1") throw Error("live observations required");
  const sb = getServiceRoleClient();
  const today = etClock(new Date()).day;
  const { data: locations, error, count } = await sb.from("locations").select("id, code, toast_restaurant_guid", { count: "exact" })
    .eq("active", true).order("id").abortSignal(AbortSignal.timeout(30_000)).retry(false);
  if (error) throw new ProbeTransportError("all", today, "locations");
  if (!locations || locations.length !== count) throw Error("incomplete shop list");
  const { shops, skipped } = classifyProbeShops(locations);
  const dates = Array.from({ length: 14 }, (_, index) => addDays(today, index - 13));
  const wageFallback = laborWageFallback(process.env.LABOR_WAGE_FALLBACK);
  const result = await probeClosingLabor({
    shops, dates, weekOf: payrollWeekStart, prove: proveClosingLaborWages,
    readWeek: (week) => withReadStage((stage) => readClosingLaborWeekSource(sb, stage, week)),
    readDay: (shop, day) => withReadStage(async (stage) => {
      const result = await readClosingLaborDate(shop.toast_restaurant_guid, day, stage, stage.signal);
      if (result.status === "transport") throw Error("Toast transport");
      return result.status === "ok" ? result.value : null;
    }),
  }, {
    price: (shop, day, weekSource, minuteRows) => withReadStage((stage) => priceClosingLaborFromSource(sb, stage, {
      locationId: shop.id, businessDate: day, minuteRows, weekSource, wageFallback,
    })),
    readRoster: (shop, guids) => withReadStage(async (stage) => {
      const result = await readClosingLaborRoster(shop.toast_restaurant_guid, guids, stage, stage.signal);
      if (result.status === "transport") throw Error("Toast transport");
      return result.status === "ok" ? result.value : null;
    }),
  });
  console.log(JSON.stringify({ ...result, skipped }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof ProbeTransportError ? error.message : "Closing labor probe failed. No measurements published.");
    process.exitCode = 1;
  });
}
