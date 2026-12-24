import { generateWeeklyCalendarSchedule, getCurrentWeekStart } from "./calendar-engine";
import { loadCalendarConfig, loadCalendarWeekPlan } from "./calendar-storage";
import { parseIsoDate } from "./calendar-utils";

// One attempt per character per app session. A failed request can be retried manually or at next startup.
export function startCalendarWeeklyService() {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const attempted = new Map<string, string>();
  let running = false;
  let rerun = false;
  async function check() {
    if (stopped || document.visibilityState === "hidden") return;
    if (running) { rerun = true; return; }
    running = true;
    try {
      const week = getCurrentWeekStart();
      const next = parseIsoDate(week);
      next.setDate(next.getDate() + 7);
      clearTimeout(timer);
      timer = setTimeout(check, Math.max(1000, next.getTime() - Date.now() + 100));
      for (const id of loadCalendarConfig().weeklyOwners ?? []) {
        if (stopped || document.visibilityState !== "visible" || getCurrentWeekStart() !== week) break;
        if (attempted.get(id) === week || loadCalendarWeekPlan("character", id, week)?.generatedAt) continue;
        attempted.set(id, week);
        await generateWeeklyCalendarSchedule("character", id, week, true);
      }
    } finally {
      running = false;
      if (rerun) { rerun = false; void check(); }
    }
  }
  document.addEventListener("visibilitychange", check);
  window.addEventListener("calendar-weekly-enabled", check);
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("calendar-weekly-enabled", check);
  };
}
