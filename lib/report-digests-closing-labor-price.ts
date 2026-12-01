import type { SupabaseClient } from "@supabase/supabase-js";
import { payrollWeekStart } from "@/lib/business-report-shared";
import { LABOR_BUILDER_VERSION, type WageFallback } from "@/lib/facts/labor-config-shared";
import { pickWage, toWageVersion, type WageVersion } from "@/lib/facts/labor-wages-shared";
import type { ClosingLaborCost } from "@/lib/report-digests-labor-shared";

type Stage = { expired(): boolean; signal: AbortSignal; onTransportFailure?(): void };
type ToastLink = { location_id: string; employee_guid: string; user_id: string };
type UserLink = { linked_at_location_id: string; user_id: string; sevenshifts_user_id: string };

/** Internal wage evidence held only for a preload run. */
export interface ClosingLaborWeekSource {
  weekStart: string;
  toastLinks: readonly unknown[];
  userLinks: readonly unknown[];
  wages: readonly WageVersion[];
}

interface WageProofInput {
  locationId: string;
  businessDate: string;
  minuteRows: ReadonlyMap<string, number>;
  weekSource: ClosingLaborWeekSource | null;
}

interface HourlyRow {
  person_key: string;
  business_date: string;
  minutes: number;
  pay_class: "hourly";
  rate_cents: number;
  rate_basis: "known" | "undated";
  carry_back_rate_cents: null;
}

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);
const isUuid = (raw: unknown): raw is string =>
  typeof raw === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(raw);
function isEmployeeId(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  // Match PostgreSQL char_length(btrim(employee_guid)): code points, trimming ASCII spaces.
  const length = [...raw.replace(/^ +| +$/g, "")].length;
  return length >= 1 && length <= 64;
}

function decimalId(raw: unknown): string | null {
  if (typeof raw === "string" && /^(?:0|[1-9]\d*)$/.test(raw)) return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  return null;
}

function count(raw: unknown): number | null {
  const digits = decimalId(raw);
  if (digits === null) return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : null;
}

function isDay(raw: unknown): raw is string {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const day = new Date(`${raw}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === raw;
}

function projectWeek(raw: unknown, weekStart: string): ClosingLaborWeekSource | null {
  if (!isRecord(raw) || raw.week_start !== weekStart ||
      !Array.isArray(raw.toast_links) || !Array.isArray(raw.user_links) || !Array.isArray(raw.wages)) return null;

  const wages: WageVersion[] = [];
  const wageKeys = new Set<string>();
  const wageSequences = new Set<number>();
  for (const row of raw.wages) {
    if (!isRecord(row)) return null;
    const account = decimalId(row.user_id);
    const wageId = decimalId(row.wage_id);
    const seq = count(row.seq);
    if (account === null || wageId === null || seq === null || count(row.wage_cents) === null ||
        (row.role_id !== null && decimalId(row.role_id) === null) ||
        (row.effective_date !== null && !isDay(row.effective_date)) ||
        typeof row.upcoming !== "boolean" || typeof row.active !== "boolean" ||
        (row.wage_type !== "hourly" && row.wage_type !== "weekly_salary" && row.wage_type !== "annual_salary")) return null;
    const key = `${account}:${wageId}`;
    if (wageKeys.has(key) || wageSequences.has(seq)) return null;
    wageKeys.add(key);
    wageSequences.add(seq);
    wages.push(toWageVersion(row));
  }
  return { weekStart, toastLinks: raw.toast_links, userLinks: raw.user_links, wages };
}

function projectShopLinks(source: ClosingLaborWeekSource, locationId: string) {
  const toastLinks: ToastLink[] = [];
  for (const link of source.toastLinks) {
    if (!isRecord(link) || link.location_id !== locationId) continue;
    if (!isEmployeeId(link.employee_guid) || !isUuid(link.user_id)) return null;
    toastLinks.push({ location_id: locationId, employee_guid: link.employee_guid, user_id: link.user_id });
  }
  const userLinks: UserLink[] = [];
  for (const link of source.userLinks) {
    if (!isRecord(link) || link.linked_at_location_id !== locationId) continue;
    const account = decimalId(link.sevenshifts_user_id);
    if (!isUuid(link.user_id) || account === null) return null;
    userLinks.push({ linked_at_location_id: locationId, user_id: link.user_id, sevenshifts_user_id: account });
  }
  return { toastLinks, userLinks };
}

function expired(stage: Stage): boolean {
  return stage.signal.aborted || stage.expired();
}

function rpcTransportFailed(stage: Stage, status: number): boolean {
  return expired(stage) || status === 0 || status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

/** One scalar JSON snapshot supplies every shop's links and wage versions for the week. */
export async function readClosingLaborWeekSource(
  sb: SupabaseClient, stage: Stage, weekStart: string,
): Promise<ClosingLaborWeekSource | null> {
  if (expired(stage) || !isDay(weekStart) || payrollWeekStart(weekStart) !== weekStart) return null;
  try {
    const { data, error, status } = await sb.rpc("fact_labor_week_source", {
      p_week_start: weekStart,
      p_builder_version: LABOR_BUILDER_VERSION,
    }).retry(false).abortSignal(stage.signal);
    if (rpcTransportFailed(stage, status)) {
      stage.onTransportFailure?.();
      return null;
    }
    if (error) return null;
    const source = projectWeek(data, weekStart);
    return expired(stage) ? null : source;
  } catch {
    stage.onTransportFailure?.();
    return null;
  }
}

/** Resolve every paid-hours contributor through that shop's links and the common wage picker. */
export function proveClosingLaborWages({ locationId, businessDate, minuteRows, weekSource }: WageProofInput) {
  const proof = {
    rows: [] as HourlyRow[], links: 0, wages: 0, conflicts: 0, unverified: false,
    peopleWithTwoHourlyRates: 0, hourlyContributors: 0, roleSpecificOnly: 0,
  };
  if (!weekSource || !isDay(businessDate) || payrollWeekStart(businessDate) !== weekSource.weekStart) {
    proof.unverified = true;
    return proof;
  }

  const shopLinks = projectShopLinks(weekSource, locationId);
  if (shopLinks === null) {
    proof.unverified = true;
    return proof;
  }
  const { toastLinks, userLinks } = shopLinks;
  for (const [employee, minutes] of minuteRows) {
    if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 1440) {
      proof.unverified = true;
      continue;
    }
    const [toastLink, duplicateToastLink] = toastLinks.filter((link) => link.employee_guid === employee);
    if (!toastLink || duplicateToastLink || toastLinks.some((link) => link.user_id === toastLink.user_id && link !== toastLink)) {
      proof.links++;
      continue;
    }
    const [userLink, duplicateUserLink] = userLinks.filter((link) => link.user_id === toastLink.user_id);
    if (!userLink || duplicateUserLink || userLinks.some((link) => link.sevenshifts_user_id === userLink.sevenshifts_user_id && link !== userLink)) {
      proof.links++;
      continue;
    }

    const versions = weekSource.wages.filter((row) => row.user_id === userLink.sevenshifts_user_id);
    const roles = new Set(versions.flatMap((row) => row.role_id === null ? [] : [row.role_id]));
    const first = pickWage(versions.filter((row) => row.role_id === null), "0", businessDate);
    const others = [...roles].map((role) => pickWage(versions, role, businessDate));
    const picks = [first, ...others];
    const rates = new Set(picks.flatMap(({ rate, payClass }) => rate && payClass === "hourly" ? [rate.wage_cents] : []));
    if (rates.size > 1) proof.peopleWithTwoHourlyRates++;

    if (!first.rate && others.some(({ rate }) => rate && rate.role_id !== null)) proof.roleSpecificOnly++;
    if (!first.rate || (first.basis !== "known" && first.basis !== "undated") ||
        others.some(({ rate, basis }) => !rate || (basis !== "known" && basis !== "undated"))) {
      proof.wages++;
      continue;
    }
    if (rates.size > 1 || picks.some((pick) => pick.payClass !== first.payClass)) {
      proof.conflicts++;
      continue;
    }
    if (first.payClass === "salaried") continue;
    if (first.rate.wage_cents <= 0) {
      proof.wages++;
      continue;
    }
    proof.hourlyContributors++;
    if (minutes === 0) continue;
    proof.rows.push({
      person_key: `u:${toastLink.user_id}`,
      business_date: businessDate,
      minutes,
      pay_class: "hourly",
      rate_cents: first.rate.wage_cents,
      rate_basis: first.basis,
      carry_back_rate_cents: null,
    });
  }
  return proof;
}

const unavailable = (): ClosingLaborCost => ({ kind: "withheld", links: 0, wages: 0, conflicts: 0, unverified: true });

export async function priceClosingLaborFromSource(
  sb: SupabaseClient, stage: Stage, input: WageProofInput & { wageFallback: WageFallback },
): Promise<ClosingLaborCost> {
  if (expired(stage)) return unavailable();
  const { locationId, businessDate, wageFallback, weekSource } = input;
  const { rows, links, wages, conflicts, unverified, hourlyContributors } = proveClosingLaborWages(input);
  if (expired(stage)) return unavailable();
  if (unverified || links || wages || conflicts) return { kind: "withheld", links, wages, conflicts, unverified };
  if (!weekSource || input.minuteRows.size === 0) return unavailable();
  if (hourlyContributors === 0) return { kind: "salary" };
  if (rows.length === 0) return unavailable();

  try {
    const { data, error, status } = await sb.rpc("fact_labor_cost_planned", {
      p_location_id: locationId,
      p_from: businessDate,
      p_to: businessDate,
      p_wage_fallback: wageFallback,
      p_plan: { mask: [businessDate], rows, only: [businessDate] },
    }).retry(false).abortSignal(stage.signal);
    if (rpcTransportFailed(stage, status)) {
      stage.onTransportFailure?.();
      return unavailable();
    }
    if (error || !Array.isArray(data) || data.length !== 1) return unavailable();
    const row: unknown = data[0];
    const minutes = rows.reduce((total, row) => total + row.minutes, 0);
    if (!isRecord(row) || row.location_id !== locationId || row.week_start !== weekSource.weekStart ||
        count(row.days_planned) !== 1 || count(row.hourly_minutes) !== minutes || count(row.estimated_rate_minutes) !== 0) return unavailable();
    const cents = count(row.hourly_straight_cents);
    return cents !== null && cents > 0 ? { kind: "priced", cents } : unavailable();
  } catch {
    stage.onTransportFailure?.();
    return unavailable();
  }
}
