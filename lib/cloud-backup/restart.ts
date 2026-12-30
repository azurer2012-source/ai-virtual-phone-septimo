import { getRuntimePwaDisplayMode } from "@/lib/pwa-display-mode";

import type { RestoreCounts } from "./engine";

const key = "float.restore.restart";
const ttl = 60_000;

export function standalone() {
  return typeof window !== "undefined" && getRuntimePwaDisplayMode() !== "browser";
}

export function completeRestore(result: RestoreCounts) {
  return result.errors.length === 0 && result.added + result.overwritten > 0;
}

export function restoreSummary(result: RestoreCounts) {
  return `新增 ${result.added}，覆盖 ${result.overwritten}，跳过 ${result.skipped}${result.errors.length ? `，${result.errors.length} 项出错` : ""}`;
}

export function rememberRestore(account: string, manual: boolean) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ account, at: Date.now(), path: location.pathname, manual }));
    return true;
  } catch { return false; }
}

export function takeRestore(standaloneLaunch: boolean) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    sessionStorage.removeItem(key);
    const value = JSON.parse(raw);
    if (typeof value.at !== "number" || typeof value.account !== "string" || typeof value.manual !== "boolean") return;
    const age = Date.now() - value.at;
    if (!(age >= 0 && age < ttl) || value.path !== location.pathname) return;
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (!value.manual && navigation?.type !== "reload") return;
    return { account: value.account, expires: value.at + ttl, manual: value.manual || standaloneLaunch };
  } catch { return; }
}

export function restartAction(marker: ReturnType<typeof takeRestore>, account: string) {
  if (!marker || marker.account !== account || marker.expires < Date.now()) return "stay";
  return marker.manual ? "hint" : "enter";
}

// The old page must never consume a pending marker on a timer. Only the
// destination consumes it, even if navigation takes several seconds.
export function createRestoreRestart(account: string, success: boolean, standaloneLaunch: boolean,
  setPending: (pending: boolean) => void) {
  let pending = false;
  let autoTimer: number | undefined;
  let retryTimer: number | undefined;

  function request(automatic = false) {
    if (pending) return;
    window.clearTimeout(autoTimer);
    const saved = success && rememberRestore(account, standaloneLaunch);
    if (automatic && !saved) return;
    pending = true;
    setPending(true);
    try {
      location.reload();
    } catch {
      if (saved) takeRestore(standaloneLaunch);
    }
    // A browser may ignore reload without throwing. Allow an explicit retry
    // on the still-visible page, but never schedule another navigation.
    retryTimer = window.setTimeout(() => {
      pending = false;
      setPending(false);
    }, 5000);
  }

  if (success && standaloneLaunch) rememberRestore(account, true);
  else if (success) autoTimer = window.setTimeout(() => request(true), 1400);
  return {
    manual: () => request(),
    dispose() {
      window.clearTimeout(autoTimer);
      window.clearTimeout(retryTimer);
    },
  };
}
