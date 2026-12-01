import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { payrollWeekStart } from "@/lib/business-report-shared";
import type { WageFallback } from "@/lib/facts/labor-config-shared";
import type { Stage } from "@/lib/preload-runner";
import { inspectClosingLaborDate, resolveClosingLaborNames } from "@/lib/report-digests-closing-labor-source";
import type { ClosingLaborDay } from "@/lib/report-digests-closing-labor-shared";
import { priceClosingLaborFromSource, readClosingLaborWeekSource } from "@/lib/report-digests-closing-labor-price";
import {
  LABOR_HOURLY_CAP_MS, laborClosingKey, type LaborMoneyIO, type SealedLaborValue,
} from "@/lib/report-digests-labor-shared";

async function restaurantFor(sb: SupabaseClient, locationId: string, stage: Stage): Promise<string | null> {
  if (stage.expired()) return null;
  const { data, error } = await sb.from("locations").select("id, toast_restaurant_guid")
    .eq("id", locationId).eq("active", true).abortSignal(stage.signal).retry(false);
  const location = !error && data?.length === 1 ? data[0] : null;
  return location?.id === locationId && typeof location.toast_restaurant_guid === "string" && location.toast_restaurant_guid.trim()
    ? location.toast_restaurant_guid : null;
}

function closedState(day: ClosingLaborDay): SealedLaborValue["state"] {
  if (day.shiftCount === 0) return "empty";
  if (day.autoClockOutCount > 0) return "auto";
  if (day.closedShiftCount === 0) return "no_closed";
  return day.paidMinutes === null ? "paid_unverified" : "verified";
}

/** One factory per enabled run. The scalar week's links and wages cover every shop. */
export function createClosingLaborReader(client: () => SupabaseClient, wageFallback: WageFallback): NonNullable<LaborMoneyIO["closing"]> {
  const weeks = new Map<string, ReturnType<typeof readClosingLaborWeekSource>>();
  function weekFor(sb: SupabaseClient, day: string, stage: Stage) {
    const week = payrollWeekStart(day);
    let pending = weeks.get(week);
    if (!pending) {
      pending = readClosingLaborWeekSource(sb, stage, week).catch(() => null);
      weeks.set(week, pending);
    }
    return pending;
  }

  return (locationId, day, needsNames) => ({
    key: laborClosingKey(locationId, day),
    capMs: LABOR_HOURLY_CAP_MS,
    start(ctx) {
      let open = true;
      let accepted: SealedLaborValue | null = null;
      const done = (async () => {
        const stage = ctx.stage("cutoff");
        const live = () => open && !stage.expired();
        if (!live()) return;
        const sb = client();
        const week = weekFor(sb, day, stage);
        const collect = async () => {
          const guid = await restaurantFor(sb, locationId, stage);
          if (!guid || !live()) return;
          const source = await inspectClosingLaborDate(guid, day, stage, stage.signal);
          if (!source || !live()) return;
          const state = closedState(source);
          accepted = {
            observedAt: source.observedAt.toISOString(), state, automaticCount: source.autoClockOutCount,
            closedHours: state === "verified" && source.paidMinutes !== null ? source.paidMinutes / 60 : null,
            openShifts: source.openShiftCount, openPeople: source.openEmployeeGuids.length, openNames: null,
            cost: { kind: "withheld", links: 0, wages: 0, conflicts: 0, unverified: true },
          };
          const names = async () => {
            if (!needsNames || !source.openShiftCount || !live()) return;
            const found = await resolveClosingLaborNames(guid, source.openEmployeeGuids, stage, stage.signal);
            if (found && accepted && live()) accepted = { ...accepted, openNames: [...found] };
          };
          const price = async () => {
            if (state !== "verified" || (!needsNames && source.openShiftCount > 0)) return;
            const weekSource = await week;
            if (!weekSource || !live()) return;
            const cost = await priceClosingLaborFromSource(sb, stage, {
              locationId, businessDate: day, minuteRows: source.employeeMinutes, weekSource, wageFallback,
            });
            if (accepted && live()) accepted = { ...accepted, cost };
          };
          await Promise.allSettled([names(), price()]);
        };
        // Keep the shared request's owning stage alive even when its own day needs no price.
        await Promise.allSettled([collect(), week]);
      })().catch(() => {});
      return { done, snapshot: () => { open = false; return accepted; } };
    },
  });
}
