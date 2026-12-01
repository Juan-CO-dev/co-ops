import { employeeFirstNames } from "./toast/labor-shared";

const DAY_ENTRY_CAP = 200;
const MINUTE_MS = 60_000;
const DAY_MINUTES = 1_440;

export interface ClosingLaborEntry {
  readonly guid: string;
  readonly employeeReference: Readonly<{ guid: string }>;
  readonly businessDate: string;
  readonly inDate: string;
  readonly outDate: string | null;
  readonly regularHours?: unknown;
  readonly overtimeHours?: unknown;
  readonly autoClockedOut?: unknown;
  readonly breaks?: unknown;
  readonly deleted: false;
}

export interface ClosingLaborDay {
  readonly observedAt: Date;
  readonly shiftCount: number;
  readonly openEmployeeGuids: readonly string[];
  readonly closedEmployeeGuids: readonly string[];
  readonly openShiftCount: number;
  readonly autoClockOutCount: number;
  readonly unverifiedHoursCount: number;
  readonly corroborationFailures: number;
  readonly closedShiftCount: number;
  readonly paidMinutes: number | null;
  readonly employeeMinutes: ReadonlyMap<string, number>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function guid(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !/\s/.test(value);
}

function instant(value: unknown): number | null {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return null;
  const date = value.slice(0, 10);
  const midnight = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function projectScalars<K extends string>(row: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, unknown>> {
  const projected: Partial<Record<K, unknown>> = {};
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    projected[key] = value === null || ["string", "boolean", "number"].includes(typeof value) ? value : undefined;
  }
  return projected;
}

function projectBreaks(value: unknown): unknown {
  if (!Array.isArray(value)) return value === null ? null : undefined;
  return Object.freeze(value.map((raw: unknown) => {
    const row = record(raw);
    return row === null ? null : Object.freeze(projectScalars(row, ["inDate", "outDate", "paid", "missed"]));
  }));
}

/** An incomplete response cannot establish a subtotal or an open-shift roster. */
export function projectClosingLaborEntries(raw: unknown, day: string): readonly ClosingLaborEntry[] | null {
  if (!Array.isArray(raw) || raw.length > DAY_ENTRY_CAP) return null;
  const businessDate = day.replaceAll("-", "");
  if (!/^\d{8}$/.test(businessDate)) return null;
  const entries: ClosingLaborEntry[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const row = record(value);
    const employeeGuid = record(row?.employeeReference)?.guid;
    const outDate = row?.outDate;
    if (row === null || !guid(row.guid) || seen.has(row.guid) || !guid(employeeGuid) ||
        typeof row.inDate !== "string" || instant(row.inDate) === null ||
        row.businessDate !== businessDate || row.deleted !== false) return null;
    if (outDate !== null && (typeof outDate !== "string" || instant(outDate) === null)) return null;
    if (outDate === null && row.autoClockedOut === true) return null;
    seen.add(row.guid);
    entries.push(Object.freeze({
      guid: row.guid,
      employeeReference: Object.freeze({ guid: employeeGuid }),
      businessDate,
      inDate: row.inDate,
      outDate,
      deleted: false,
      ...projectScalars(row, ["regularHours", "overtimeHours", "autoClockedOut"]),
      ...(Object.hasOwn(row, "breaks") ? { breaks: projectBreaks(row.breaks) } : {}),
    }));
  }
  return Object.freeze(entries);
}

function hours(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function unpaidBreakMinutes(raw: unknown, shiftStart: number, shiftEnd: number): number | null {
  if (!Array.isArray(raw)) return null;
  const intervals: { start: number; end: number; paid: boolean }[] = [];
  for (const value of raw) {
    const row = record(value);
    if (row === null || typeof row.paid !== "boolean" || typeof row.missed !== "boolean") return null;
    if (row.missed) continue;
    const start = instant(row.inDate);
    const end = instant(row.outDate);
    if (start === null || end === null || start < shiftStart || end <= start || end > shiftEnd) return null;
    intervals.push({ start, end, paid: row.paid });
  }
  intervals.sort((a, b) => a.start - b.start);
  let lastEnd = shiftStart;
  let unpaidMs = 0;
  for (const { start, end, paid } of intervals) {
    if (start < lastEnd) return null;
    lastEnd = end;
    if (!paid) unpaidMs += end - start;
  }
  return unpaidMs / MINUTE_MS;
}

function provePaidMinutes(entry: ClosingLaborEntry, start: number, end: number): number | "uncorroborated" | null {
  if (entry.autoClockedOut !== false || !hours(entry.regularHours) || !hours(entry.overtimeHours)) return null;
  if (end < start) return null;
  const unpaid = unpaidBreakMinutes(entry.breaks, start, end);
  if (unpaid === null) return null;
  const reported = (entry.regularHours + entry.overtimeHours) * 60;
  if (!Number.isFinite(reported)) return null;
  const elapsedPaid = (end - start) / MINUTE_MS - unpaid;
  // Absorb binary rounding at the inclusive one-minute boundary.
  const precision = Number.EPSILON * Math.max(1, reported, elapsedPaid) * 4;
  return Math.abs(reported - elapsedPaid) <= 1 + precision ? reported : "uncorroborated";
}

function overlappingShifts(intervals: { start: number; end: number }[]): boolean {
  intervals.sort((a, b) => a.start - b.start);
  let previousEnd = -Infinity;
  for (const { start, end } of intervals) {
    if (start < previousEnd) return true;
    previousEnd = end;
  }
  return false;
}

export function verifyClosingLaborHours(entries: readonly ClosingLaborEntry[], observedAt: Date): ClosingLaborDay {
  const openPeople = new Set<string>();
  const closedPeople = new Set<string>();
  const personMinutes = new Map<string, number>();
  const intervals = new Map<string, { start: number; end: number }[]>();
  let openShiftCount = 0;
  let autoClockOutCount = 0;
  let unverifiedHoursCount = 0;
  let corroborationFailures = 0;
  let reportedMinutes = 0;
  for (const entry of entries) {
    const person = entry.employeeReference.guid;
    const start = Date.parse(entry.inDate);
    const end = entry.outDate === null ? Infinity : Date.parse(entry.outDate);
    if (end > start) {
      const employeeShifts = intervals.get(person) ?? [];
      employeeShifts.push({ start, end });
      intervals.set(person, employeeShifts);
    }
    if (entry.outDate === null) {
      openPeople.add(person);
      openShiftCount++;
      continue;
    }
    closedPeople.add(person);
    if (entry.autoClockedOut === true) {
      autoClockOutCount++;
      continue;
    }
    const minutes = provePaidMinutes(entry, start, end);
    if (typeof minutes !== "number") {
      unverifiedHoursCount++;
      if (minutes === "uncorroborated") corroborationFailures++;
      continue;
    }
    personMinutes.set(person, (personMinutes.get(person) ?? 0) + minutes);
    reportedMinutes += minutes;
  }
  for (const [person, employeeShifts] of intervals) {
    if ((personMinutes.get(person) ?? 0) > DAY_MINUTES || overlappingShifts(employeeShifts)) unverifiedHoursCount++;
  }
  const employeeMinutes = new Map<string, number>();
  for (const [person, minutes] of personMinutes) {
    employeeMinutes.set(person, Math.round(minutes));
  }
  const closedShiftCount = entries.length - openShiftCount;
  const verified = closedShiftCount > 0 && autoClockOutCount === 0 && unverifiedHoursCount === 0;
  return {
    observedAt,
    shiftCount: entries.length,
    openEmployeeGuids: Object.freeze([...openPeople]),
    closedEmployeeGuids: Object.freeze([...closedPeople]),
    openShiftCount,
    autoClockOutCount,
    unverifiedHoursCount,
    corroborationFailures,
    closedShiftCount,
    paidMinutes: verified ? reportedMinutes : null,
    employeeMinutes: verified ? employeeMinutes : new Map(),
  };
}

export function projectClosingLaborNames(raw: readonly unknown[], employeeGuids: readonly string[]): readonly string[] | null {
  const needed = new Set(employeeGuids);
  const candidates = new Map<string, Record<string, unknown>>();
  for (const value of raw) {
    const row = record(value);
    if (row === null || row.deleted === true || typeof row.guid !== "string" || !needed.has(row.guid)) continue;
    if (!guid(row.guid) || candidates.has(row.guid)) return null;
    candidates.set(row.guid, row);
  }
  const byGuid = employeeFirstNames([...candidates.values()]);
  const names: string[] = [];
  for (const id of needed) {
    const name = byGuid.get(id);
    if (name === undefined) return null;
    names.push(name);
  }
  return Object.freeze(names);
}
