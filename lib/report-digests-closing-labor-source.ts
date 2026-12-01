import "server-only";
import {
  projectClosingLaborEntries,
  projectClosingLaborNames,
  verifyClosingLaborHours,
  type ClosingLaborDay,
} from "./report-digests-closing-labor-shared";

export interface ClosingLaborStage {
  expired(): boolean;
}

type ReadResult<T> = { status: "ok"; value: T } | { status: "population" | "transport" };
type GetPage = (path: string) => Promise<{ data: unknown; nextPageToken: string | null }>;
type ClosingRoster = { size: number; names: readonly string[] | null };
const ROSTER_PAGE_CAP = 25;
const ROSTER_RECORD_CAP = 5_000;

async function readToastLabor<T>(
  restaurantGuid: string, stage: ClosingLaborStage, signal: AbortSignal,
  read: (getPage: GetPage) => Promise<ReadResult<T>>,
): Promise<ReadResult<T>> {
  const expired = () => signal.aborted || stage.expired();
  if (expired() || !restaurantGuid) return { status: "transport" };
  try {
    const { toastConfigured, toastGetPage } = await import("./toast/client");
    if (!toastConfigured() || process.env.TOAST_FIXTURES === "1") return { status: "transport" };
    const result = await read((path) => toastGetPage<unknown>(path, restaurantGuid, signal, expired));
    return expired() ? { status: "transport" } : result;
  } catch {
    return { status: "transport" };
  }
}

export function readClosingLaborDate(
  restaurantGuid: string,
  day: string,
  stage: ClosingLaborStage,
  signal: AbortSignal,
  now: () => Date = () => new Date(),
): Promise<ReadResult<ClosingLaborDay>> {
  return readToastLabor<ClosingLaborDay>(restaurantGuid, stage, signal, async (getPage) => {
    const page = await getPage("/labor/v1/timeEntries?businessDate=" + day.replaceAll("-", ""));
    if (page.nextPageToken !== null) return { status: "population" };
    const observedAt = now();
    const entries = projectClosingLaborEntries(page.data, day);
    return entries === null ? { status: "population" } : { status: "ok", value: verifyClosingLaborHours(entries, observedAt) };
  });
}

export async function inspectClosingLaborDate(...args: Parameters<typeof readClosingLaborDate>): Promise<ClosingLaborDay | null> {
  const result = await readClosingLaborDate(...args);
  return result.status === "ok" ? result.value : null;
}

export function readClosingLaborRoster(
  restaurantGuid: string,
  employeeGuids: readonly string[],
  stage: ClosingLaborStage,
  signal: AbortSignal,
): Promise<ReadResult<ClosingRoster>> {
  return readToastLabor<ClosingRoster>(restaurantGuid, stage, signal, async (getPage) => {
    const records: unknown[] = [];
    const seenTokens = new Set<string>();
    let path = "/labor/v1/employees";
    for (let pages = 0; pages < ROSTER_PAGE_CAP; pages++) {
      const { data, nextPageToken } = await getPage(path);
      if (!Array.isArray(data) || records.length + data.length > ROSTER_RECORD_CAP) return { status: "population" };
      records.push(...data);
      if (nextPageToken === null) {
        return { status: "ok", value: { size: records.length, names: projectClosingLaborNames(records, employeeGuids) } };
      }
      if (seenTokens.has(nextPageToken)) return { status: "population" };
      seenTokens.add(nextPageToken);
      path = "/labor/v1/employees?pageToken=" + encodeURIComponent(nextPageToken);
    }
    return { status: "population" };
  });
}

export async function resolveClosingLaborNames(
  restaurantGuid: string,
  employeeGuids: readonly string[],
  stage: ClosingLaborStage,
  signal: AbortSignal,
): Promise<readonly string[] | null> {
  const result = await readClosingLaborRoster(restaurantGuid, employeeGuids, stage, signal);
  return result.status === "ok" ? result.value.names : null;
}
