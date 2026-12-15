import { clearPelekanDraftsByDayCodes } from "@/components/pelekan/daily/useLocalTaskDraft";
import { clearPelekanMoodByDayCodes } from "@/hooks/useMoodHistory";
import AsyncStorage from "@react-native-async-storage/async-storage";

export type SookhtanRepeatCleanupEvent = {
  id: string;
  fromDay: number;
  toDay: number;
  affectedDayIds: string[];
};

const cleanupByEventId = new Map<string, Promise<void>>();

export async function applySookhtanRepeatCleanup(
  event: SookhtanRepeatCleanupEvent,
): Promise<void> {
  const validEvent =
    typeof event.id === "string" &&
    event.id.trim().length > 0 &&
    (event.fromDay === 1 || event.fromDay === 7) &&
    event.toDay === 14 &&
    Array.isArray(event.affectedDayIds) &&
    event.affectedDayIds.length === event.toDay - event.fromDay + 1 &&
    event.affectedDayIds.every(
      (id) => typeof id === "string" && id.trim().length > 0,
    ) &&
    new Set(event.affectedDayIds).size === event.affectedDayIds.length;

  if (!validEvent) {
    throw new Error("INVALID_SOOKHTAN_REPEAT_CLEANUP_EVENT");
  }

  const running = cleanupByEventId.get(event.id);
  if (running) return running;

  const markerKey = `pelekan:sookhtan:repeat-cleaned:${event.id}`;

  const cleanup = (async () => {
    if ((await AsyncStorage.getItem(markerKey)) === "1") {
      return;
    }

    await clearPelekanDraftsByDayCodes(event.affectedDayIds);
    await clearPelekanMoodByDayCodes(event.affectedDayIds);
    await AsyncStorage.setItem(markerKey, "1");
  })();

  cleanupByEventId.set(event.id, cleanup);

  try {
    await cleanup;
  } finally {
    cleanupByEventId.delete(event.id);
  }
}

export async function syncSookhtanRepeatCleanup(token: string): Promise<void> {
  const response = await fetch(
    "https://api.qoqnoos.app/api/pelekan/baseline-followup/state",
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Cache-Control": "no-store",
      },
    },
  );

  const json = await response.json().catch(() => null);

  if (!response.ok || json?.ok !== true) {
    throw new Error("وضعیت تکرار سوختن دریافت نشد. دوباره تلاش کن.");
  }

  const event = json.data?.session?.repeatEvent;

  if (event) {
    await applySookhtanRepeatCleanup(event);
  }
}