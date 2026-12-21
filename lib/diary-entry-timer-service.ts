import { bgSetInterval } from "./bg-timer";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { generateDiaryEntryForCharacter } from "./diary-entry-engine";
import {
  createDiaryEntry,
  loadDiaryEntries,
  loadDiaryEntryTimerSettings,
  writeDiaryTimerState,
} from "./diary-entry-storage";
import { isDiaryGenerating } from "./diary-generating-tracker";
import type { DiaryEntryTimerSettings } from "./diary-entry-types";

const CHECK_INTERVAL_MS = 60_000;
const RETRY_DELAY_MS = 30 * 60_000;
const MAX_RETRIES = 2;
const FAILURE_PAUSE_MS = 24 * 60 * 60_000;

export const DIARY_ENTRIES_UPDATED_EVENT = "diary-entries-updated";
export const DIARY_ENTRY_TIMER_SETTINGS_UPDATED_EVENT = "diary-entry-timer-settings-updated";

let stopInterval: (() => void) | null = null;
let running = false;

function dispatchGlobalNotice(message: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("global-notice", { detail: message }));
}

function dispatchEntriesUpdated(createdCount: number, failedCount: number): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DIARY_ENTRIES_UPDATED_EVENT, {
    detail: { source: "timer", createdCount, failedCount },
  }));
}

function resolveTimerTargets(settings: DiaryEntryTimerSettings, characters: Character[]): Character[] {
  const scheduledIds = settings.characterIds.length > 0
    ? settings.characterIds
    : characters.map(character => character.id);
  const uniqueIds = Array.from(new Set(scheduledIds.filter(Boolean)));
  return uniqueIds
    .map(characterId => characters.find(character => character.id === characterId))
    .filter(Boolean) as Character[];
}

function isDue(settings: DiaryEntryTimerSettings, id: string): boolean {
  if (!settings.enabled || isDiaryGenerating(id)) return false;
  if (settings.characterIds.length && !settings.characterIds.includes(id)) return false;
  const now = Date.now();
  if (settings.retries[id]?.nextAt > now) return false;
  const last = Date.parse(settings.lastSuccessAtByCharacter[id]);
  return !Number.isFinite(last) || now - last >= settings.intervalHours * 3_600_000;
}

function scheduleRetry(id: string): void {
  const latest = loadDiaryEntryTimerSettings();
  const failures = (latest.retries[id]?.failures ?? 0) + 1;
  latest.retries[id] = failures <= MAX_RETRIES
    ? { failures, nextAt: Date.now() + RETRY_DELAY_MS }
    : { failures: 0, nextAt: Date.now() + FAILURE_PAUSE_MS };
  writeDiaryTimerState(latest);
}

export async function runDiaryEntryTimerCheck(): Promise<void> {
  if (typeof window === "undefined" || running) return;

  const settings = loadDiaryEntryTimerSettings(true);
  if (!settings.enabled) return;
  const dueTargets = resolveTimerTargets(settings, loadCharacters()).filter(c => isDue(settings, c.id));
  if (dueTargets.length === 0) return;

  running = true;
  let createdCount = 0;
  const createdNames: string[] = [];
  const failedNames: string[] = [];

  try {
    for (const character of dueTargets) {
      // Another character's request may have taken minutes.
      if (!isDue(loadDiaryEntryTimerSettings(), character.id)) continue;
      try {
        const draft = await generateDiaryEntryForCharacter(character.id, loadDiaryEntries(), "timer");
        if (!isDue(loadDiaryEntryTimerSettings(), character.id)) continue;
        createDiaryEntry({
          characterId: character.id,
          characterName: character.name,
          title: draft.title,
          mood: draft.mood,
          weather: draft.weather,
          tags: draft.tags,
          body: draft.body,
          blocks: draft.blocks,
          trigger: "timer",
        });
        createdCount += 1;
        createdNames.push(character.name);
      } catch (error) {
        if (!isDue(loadDiaryEntryTimerSettings(), character.id)) continue;
        scheduleRetry(character.id);
        failedNames.push(character.name);
        console.warn("[DiaryEntryTimer] failed to generate diary entry:", character.name, error);
      }
    }

    if (createdCount > 0 || failedNames.length > 0) {
      dispatchEntriesUpdated(createdCount, failedNames.length);
    }
    if (createdCount === 1 && failedNames.length === 0) {
      dispatchGlobalNotice(`${createdNames[0] ?? "角色"} 写了一篇日记。`);
    } else if (createdCount > 0) {
      dispatchGlobalNotice(`已生成 ${createdCount} 篇定时日记${failedNames.length ? `，${failedNames.length} 个失败` : ""}。`);
    } else if (failedNames.length > 0) {
      dispatchGlobalNotice(`定时日记生成失败：${failedNames.join("、")}`);
    }
  } finally {
    running = false;
  }
}

function handleVisibilityChange(): void {
  if (typeof document === "undefined" || document.visibilityState !== "visible") return;
  void runDiaryEntryTimerCheck();
}

function handleSettingsUpdated(): void {
  void runDiaryEntryTimerCheck();
}

export function startDiaryEntryTimerService(): void {
  if (typeof window === "undefined" || stopInterval) return;
  stopInterval = bgSetInterval(() => {
    void runDiaryEntryTimerCheck();
  }, CHECK_INTERVAL_MS);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener(DIARY_ENTRY_TIMER_SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
  void runDiaryEntryTimerCheck();
}

export function stopDiaryEntryTimerService(): void {
  if (stopInterval) {
    stopInterval();
    stopInterval = null;
  }
  if (typeof window === "undefined") return;
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  window.removeEventListener(DIARY_ENTRY_TIMER_SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
}
