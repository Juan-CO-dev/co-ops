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

async function readTerminalPage(
  path: string, restaurantGuid: string, stage: ClosingLaborStage, signal: AbortSignal,
): Promise<unknown> {
  const expired = () => signal.aborted || stage.expired();
  if (expired() || !restaurantGuid) return null;
  try {
    const { toastConfigured, toastGetPage } = await import("./toast/client");
    if (!toastConfigured() || process.env.TOAST_FIXTURES === "1") return null;
    const page = await toastGetPage<unknown>(path, restaurantGuid, signal, expired);
    return expired() || page.nextPageToken !== null ? null : page.data;
  } catch {
    return null;
  }
}

export async function inspectClosingLaborDate(
  restaurantGuid: string,
  day: string,
  stage: ClosingLaborStage,
  signal: AbortSignal,
  now: () => Date = () => new Date(),
): Promise<ClosingLaborDay | null> {
  const raw = await readTerminalPage(
    "/labor/v1/timeEntries?businessDate=" + day.replaceAll("-", ""),
    restaurantGuid, stage, signal,
  );
  if (raw === null) return null;
  const observedAt = now();
  const entries = projectClosingLaborEntries(raw, day);
  if (entries === null) return null;
  const evidence = verifyClosingLaborHours(entries, observedAt);
  return signal.aborted || stage.expired() ? null : evidence;
}

export async function resolveClosingLaborNames(
  restaurantGuid: string,
  employeeGuids: readonly string[],
  stage: ClosingLaborStage,
  signal: AbortSignal,
): Promise<readonly string[] | null> {
  const raw = await readTerminalPage("/labor/v1/employees", restaurantGuid, stage, signal);
  const names = projectClosingLaborNames(raw, employeeGuids);
  return signal.aborted || stage.expired() ? null : names;
}
