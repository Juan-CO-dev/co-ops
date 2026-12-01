// CC's read-only switch-decision probe. Run from the checkout with the intended read credentials in the environment:
// node --conditions=react-server --import tsx scripts/probe-labor-closing.mjs
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

function latency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50Ms: sorted[Math.ceil(sorted.length / 2) - 1], maxMs: sorted.at(-1) };
}

// Keep the entire report until all reads succeed. A failed observation cannot be mistaken for a measured zero.
export async function probeClosingLabor({ shops, dates, weekOf, readWeek, readDay, prove, clock = performance.now.bind(performance) }) {
  const weeks = new Map();
  const weekMs = [];
  const dayMs = [];
  const rows = [];
  async function timed(read, samples) {
    const start = clock();
    const result = await read();
    if (!result) throw Error("unverified observation");
    samples.push(Math.round(clock() - start));
    return result;
  }
  for (const day of dates) {
    const weekStart = weekOf(day);
    for (const shop of shops) {
      if (!weeks.has(weekStart)) weeks.set(weekStart, timed(() => readWeek(weekStart), weekMs));
      const [weekSource, evidence] = await Promise.all([weeks.get(weekStart), timed(() => readDay(shop, day), dayMs)]);
      // Wage picks are independent of L3. Zero minutes here request classification only, including for a
      // closed person whose reported hours could not be corroborated. No pricing RPC is needed for L11.
      const minuteRows = new Map(evidence.closedEmployeeGuids.map((guid) => [guid, 0]));
      const wages = prove({ locationId: shop.id, businessDate: day, minuteRows, weekSource });
      if (wages.unverified) throw Error("unverified wage observation");
      rows.push({
        shop: shop.code, day,
        daysPassingL3: Number(evidence.closedShiftCount > 0 && evidence.paidMinutes !== null && evidence.autoClockOutCount === 0),
        daysPassingL11: Number(minuteRows.size > 0 && wages.links + wages.wages + wages.conflicts === 0),
        entriesFailingCorroboration: evidence.corroborationFailures,
        peopleWithTwoHourlyRates: wages.peopleWithTwoHourlyRates,
      });
    }
  }
  return { rows, latency: { weekSource: latency(weekMs), toastDay: latency(dayMs) } };
}

async function main() {
  const require = createRequire(import.meta.url);
  const { getServiceRoleClient } = require("../lib/supabase-server.ts");
  const { toastConfigured } = require("../lib/toast/client.ts");
  const { inspectClosingLaborDate } = require("../lib/report-digests-closing-labor-source.ts");
  const { proveClosingLaborWages, readClosingLaborWeekSource } = require("../lib/report-digests-closing-labor-price.ts");
  const { payrollWeekStart } = require("../lib/business-report-shared.ts");
  const { addDays, etClock } = require("../lib/report-digests-shared.ts");
  if (!toastConfigured() || process.env.TOAST_FIXTURES === "1") throw Error("live observations required");
  const sb = getServiceRoleClient();
  const { data: shops, error, count } = await sb.from("locations").select("id, code, toast_restaurant_guid", { count: "exact" })
    .eq("active", true).order("id").abortSignal(AbortSignal.timeout(30_000)).retry(false);
  if (error || !shops?.length || shops.length !== count || shops.some((shop) => !shop.toast_restaurant_guid || !shop.code)) {
    throw Error("incomplete shop list");
  }
  const today = etClock(new Date()).day;
  const dates = Array.from({ length: 14 }, (_, index) => addDays(today, index - 13));
  const stage = () => {
    const deadlineAt = performance.now() + 30_000;
    const signal = AbortSignal.timeout(30_000);
    return { signal, deadlineAt, expired: () => signal.aborted || performance.now() >= deadlineAt };
  };
  const result = await probeClosingLabor({
    shops, dates, weekOf: payrollWeekStart, prove: proveClosingLaborWages,
    readWeek: (week) => readClosingLaborWeekSource(sb, stage(), week),
    readDay: (shop, day) => {
      const guard = stage();
      return inspectClosingLaborDate(shop.toast_restaurant_guid, day, guard, guard.signal);
    },
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Closing labor probe failed. No measurements published.");
    process.exitCode = 1;
  });
}
