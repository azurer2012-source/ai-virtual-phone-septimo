import { expandRoutines, originalRoutineDate, routineConflict } from "./calendar-routines";
import type { CalendarRoutine, RoutineDraft, CalendarColorKey, CalendarOwnerType, CalendarScheduleItem, CalendarWeekPlan } from "./calendar-types";
import {
  formatIsoDate,
  parseIsoDate,
  getOwnerStorageKey,
  getWeekDates,
  getWeekStartIso,
  getWeekdayLabel,
  isCalendarColorKey,
  isCalendarTimeRangeAllowed,
  normalizeTime,
  pickScheduleColorKey,
  sanitizeScheduleEmoji,
  sortScheduleItems,
  timeToMinutes,
} from "./calendar-utils";
import { kvGet, kvReadPersisted, kvSet, registerKvMigration } from "./kv-db";

const STORAGE_KEY = "ai_phone_calendar_plans_v1";
const CALENDAR_CONFIG_KEY = "ai_phone_calendar_config_v1";
registerKvMigration(STORAGE_KEY);
registerKvMigration(CALENDAR_CONFIG_KEY);

type PersistedCalendarStore = {
  plans: CalendarWeekPlan[];
  routines?: CalendarRoutine[];
};

export type CalendarConfig = {
  weeklyOwners?: string[];
  chatSyncOwners?: string[];
  autoGenerateEnabled: boolean;
  theme: string;
  /** 1 为单日清单，2/3/5/7 为多日时间轴 */
  daysPerPage: number;
};

const DEFAULT_CALENDAR_CONFIG: CalendarConfig = {
  autoGenerateEnabled: false,
  theme: "light",
  daysPerPage: 1,
};

export const CALENDAR_DAYS_PER_PAGE_OPTIONS = [1, 2, 3, 5, 7] as const;

export function normalizeCalendarDaysPerPage(value: unknown): number {
  const num = typeof value === "number" ? Math.round(value) : NaN;
  return (CALENDAR_DAYS_PER_PAGE_OPTIONS as readonly number[]).includes(num)
    ? num
    : DEFAULT_CALENDAR_CONFIG.daysPerPage;
}

/** 旧版主题 id → 新版主题 id（v2 改版后主题全部重定义） */
const LEGACY_THEME_MAP: Record<string, string> = {
  ocean: "light",
  orange: "cream",
  honey: "cream",
  melon: "mint",
};

export const CALENDAR_THEME_IDS = ["light", "dark", "cream", "mint", "mist", "sakura"] as const;

export function normalizeCalendarTheme(theme: unknown): string {
  if (typeof theme !== "string" || !theme) return DEFAULT_CALENDAR_CONFIG.theme;
  const mapped = LEGACY_THEME_MAP[theme] ?? theme;
  return (CALENDAR_THEME_IDS as readonly string[]).includes(mapped) ? mapped : DEFAULT_CALENDAR_CONFIG.theme;
}

function loadStore(): PersistedCalendarStore {
  if (typeof window === "undefined") return { plans: [] };
  try {
    const raw = kvGet(STORAGE_KEY);
    if (!raw) return { plans: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedCalendarStore>;
    return { ...parsed, plans: Array.isArray(parsed.plans) ? parsed.plans : [],
      routines: Array.isArray(parsed.routines) ? parsed.routines : [] };
  } catch {
    return { plans: [] };
  }
}

function saveStore(store: PersistedCalendarStore): void {
  if (typeof window === "undefined") return;
  kvSet(STORAGE_KEY, JSON.stringify(store));
}

export function loadCalendarConfig(): CalendarConfig {
  if (typeof window === "undefined") return { ...DEFAULT_CALENDAR_CONFIG };
  try {
    const raw = kvGet(CALENDAR_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CALENDAR_CONFIG };
    const parsed = { ...DEFAULT_CALENDAR_CONFIG, ...JSON.parse(raw) } as CalendarConfig;
    parsed.theme = normalizeCalendarTheme(parsed.theme);
    if (!Array.isArray(parsed.chatSyncOwners)) parsed.chatSyncOwners = [];
    if (!Array.isArray(parsed.weeklyOwners)) parsed.weeklyOwners = [];
    parsed.daysPerPage = normalizeCalendarDaysPerPage(parsed.daysPerPage);
    return parsed;
  } catch {
    return { ...DEFAULT_CALENDAR_CONFIG };
  }
}

export function saveCalendarConfig(config: CalendarConfig): void {
  if (typeof window === "undefined") return;
  kvSet(CALENDAR_CONFIG_KEY, JSON.stringify(config));
}

export function loadCharacterRoutines(ownerId: string): RoutineDraft[] {
  return (loadStore().routines ?? []).filter(r => r.ownerId === ownerId && !r.until)
    .map(({ id, days, title, location, startTime, endTime, emoji, colorKey }) =>
      ({ id, days, title, location, startTime, endTime, emoji, colorKey }));
}

export function saveCharacterRoutines(ownerId: string, rows: RoutineDraft[], previous: RoutineDraft[]) {
  const error = routineConflict(rows);
  if (error) throw new Error(error);
  if (!ownerId || JSON.stringify(previous) !== JSON.stringify(loadCharacterRoutines(ownerId))) {
    throw new Error("作息已有变化，请返回后重新打开");
  }
  const store = loadStore();
  const today = formatIsoDate(new Date());
  const updatedAt = new Date().toISOString();
  const unchanged = new Set(previous.filter(old =>
    rows.some(row => row.id === old.id && JSON.stringify(old) === JSON.stringify(row))).map(row => row.id));
  const routines: CalendarRoutine[] = [];
  for (const rule of store.routines ?? []) {
    if (rule.ownerId !== ownerId || rule.until || unchanged.has(rule.id)) routines.push(rule);
    else if (rule.from < today) routines.push({ ...rule, until: today });
  }
  for (const row of rows) {
    if (!unchanged.has(row.id)) routines.push({ ...row, ownerId, from: today, updatedAt });
  }
  saveStore({ ...store, routines });
}

function storedWeek(store: PersistedCalendarStore, type: CalendarOwnerType, id: string, start: string) {
  return store.plans.find(p => p.ownerType === type && p.ownerId === id && p.weekStart === start);
}

function readWeek(store: PersistedCalendarStore, ownerType: CalendarOwnerType, ownerId: string,
  weekStart: string, rules: CalendarRoutine[]): CalendarWeekPlan | null {
  const plan = storedWeek(store, ownerType, ownerId, weekStart);
  const instances = expandRoutines(rules, weekStart).filter(item => !plan?.skipped?.includes(item.id));
  if (!plan && !instances.length) return null;
  const saved = (plan?.items ?? []).filter(item => isCalendarTimeRangeAllowed(item.startTime, item.endTime))
    .map(item => ({ ...item, weekday: item.weekday || getWeekdayLabel(item.date),
      colorKey: item.colorKey || pickScheduleColorKey(item.startTime) }));
  return {
    ...(plan ?? { id: "week:" + ownerId + ":" + weekStart, ownerType, ownerId, weekStart, updatedAt: instances[0].updatedAt }),
    items: sortScheduleItems([...saved, ...instances]),
  };
}

export function loadCalendarWeekPlan(
  ownerType: CalendarOwnerType, ownerId: string, weekStart: string,
): CalendarWeekPlan | null {
  const store = loadStore();
  const rules = ownerType === "character" ? store.routines?.filter(r => r.ownerId === ownerId) ?? [] : [];
  return readWeek(store, ownerType, ownerId, weekStart, rules);
}

/** Only expand the finite range displayed by the calendar. Other callers retain all saved weeks. */
export function loadOwnerCalendarPlans(
  ownerType: CalendarOwnerType, ownerId: string, range?: { from: Date; to: Date },
): CalendarWeekPlan[] {
  const store = loadStore();
  const starts = new Set(store.plans.filter(p => p.ownerType === ownerType && p.ownerId === ownerId).map(p => p.weekStart));
  const rules = ownerType === "character" ? store.routines?.filter(r => r.ownerId === ownerId) ?? [] : [];
  if (rules.length) {
    const cursor = parseIsoDate(getWeekStartIso(range?.from ?? new Date()));
    const end = range?.to ?? new Date();
    for (; cursor <= end; cursor.setDate(cursor.getDate() + 7)) starts.add(formatIsoDate(cursor));
  }
  return [...starts].sort().map(start => readWeek(store, ownerType, ownerId, start, rules))
    .filter((plan): plan is CalendarWeekPlan => !!plan);
}

function writableWeek(store: PersistedCalendarStore, ownerType: CalendarOwnerType, ownerId: string, weekStart: string) {
  let plan = storedWeek(store, ownerType, ownerId, weekStart);
  const now = new Date().toISOString();
  if (!plan) {
    plan = { id: "calendar_week_" + crypto.randomUUID(), ownerType, ownerId, weekStart, items: [], updatedAt: now };
    store.plans.push(plan);
  }
  plan.updatedAt = now;
  return plan;
}

export function replaceCalendarWeekItems(
  ownerType: CalendarOwnerType, ownerId: string, weekStart: string, items: CalendarScheduleItem[],
): CalendarWeekPlan {
  const store = loadStore();
  const plan = writableWeek(store, ownerType, ownerId, weekStart);
  // Projected occurrences must never become ordinary, permanently stored copies.
  plan.items = sortScheduleItems(items.filter(item => item.source !== "routine"));
  saveStore(store);
  return loadCalendarWeekPlan(ownerType, ownerId, weekStart)!;
}

function reserveReleasedSlot(plan: CalendarWeekPlan, item: CalendarScheduleItem) {
  if (item.source !== "appointment" && item.source !== "generated") return;
  const { date, startTime, endTime } = item;
  const slots = plan.released ??= [];
  if (!slots.some(s => s.date === date && s.startTime === startTime && s.endTime === endTime))
    slots.push({ date, startTime, endTime });
}

function skipOccurrence(store: PersistedCalendarStore, ownerId: string, itemId: string) {
  const date = originalRoutineDate(itemId);
  if (!date) return;
  const original = writableWeek(store, "character", ownerId, getWeekStartIso(parseIsoDate(date)));
  original.skipped = [...new Set([...(original.skipped ?? []), itemId])];
}

export function upsertCalendarScheduleItem(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  item: Omit<CalendarScheduleItem, "id" | "weekday" | "colorKey" | "createdAt" | "updatedAt"> & Partial<Pick<CalendarScheduleItem, "id" | "weekday" | "colorKey" | "createdAt" | "updatedAt">>,
): CalendarWeekPlan {
  const store = loadStore();
  const plan = writableWeek(store, ownerType, ownerId, weekStart);
  if (item.id) {
    if (ownerType === "character") skipOccurrence(store, ownerId, item.id);
    // Moving across weeks and suppressing the old occurrence are a single KV write.
    for (const old of store.plans) {
      if (old.ownerType === ownerType && old.ownerId === ownerId && old.items.some(i => i.id === item.id)) {
        const previous = old.items.find(i => i.id === item.id)!;
        if (previous.date !== item.date || previous.startTime !== item.startTime || previous.endTime !== item.endTime)
          reserveReleasedSlot(old, previous);
        old.items = old.items.filter(i => i.id !== item.id);
        old.updatedAt = plan.updatedAt;
      }
    }
  }
  const now = new Date().toISOString();
  const normalized: CalendarScheduleItem = {
    id: item.id ?? `calendar_item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    date: item.date,
    weekday: item.weekday || getWeekdayLabel(item.date),
    startTime: item.startTime,
    endTime: item.endTime,
    location: item.location.trim(),
    title: item.title.trim(),
    emoji: sanitizeScheduleEmoji(item.emoji),
    colorKey: item.colorKey || pickScheduleColorKey(item.startTime),
    source: item.source === "routine" ? "manual" : item.source,
    createdAt: item.createdAt ?? now,
    updatedAt: now,
  };
  plan.items = sortScheduleItems([...plan.items, normalized]);
  saveStore(store);
  return loadCalendarWeekPlan(ownerType, ownerId, weekStart)!;
}

export function deleteCalendarScheduleItem(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  itemId: string,
): CalendarWeekPlan {
  const store = loadStore();
  const plan = writableWeek(store, ownerType, ownerId, weekStart);
  if (ownerType === "character") skipOccurrence(store, ownerId, itemId);
  const previous = plan.items.find(item => item.id === itemId);
  if (previous) reserveReleasedSlot(plan, previous);
  plan.items = plan.items.filter(item => item.id !== itemId);
  saveStore(store);
  return loadCalendarWeekPlan(ownerType, ownerId, weekStart)!;
}

export function formatCalendarScheduleForPrompt(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  omitGenerated = false,
): string {
  const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  if (plan && omitGenerated) plan.items = plan.items.filter(item => item.source !== "generated");
  if (!plan || plan.items.length === 0) {
    return "本周暂无明确日程安排。";
  }

  const grouped = new Map<string, CalendarScheduleItem[]>();
  for (const item of plan.items) {
    const arr = grouped.get(item.date) || [];
    arr.push(item);
    grouped.set(item.date, arr);
  }

  return getWeekDates(weekStart)
    .map(date => {
      const items = sortScheduleItems(grouped.get(date) || []);
      if (items.length === 0) {
        return `${date} ${getWeekdayLabel(date)}：暂无明确安排`;
      }
      const summary = items
        .map(item => `${item.startTime}-${item.endTime} @${item.location || "未定"} ${item.title}`)
        .join("；");
      return `${date} ${getWeekdayLabel(date)}：${summary}`;
    })
    .join("\n");
}

export function formatCalendarScheduleItemForPrompt(item: Pick<CalendarScheduleItem, "startTime" | "endTime" | "location" | "title">): string {
  return `${item.startTime}-${item.endTime} @${item.location || "未定"} ${item.title}`;
}

/** Private chat reads a single snapshot. Only look across weeks for a referenced day. */
export function privateChatSchedule(ownerId: string, now: Date, question = "") {
  const store = loadStore();
  const rules = store.routines?.filter(r => r.ownerId === ownerId) ?? [];
  const today = formatIsoDate(now);
  const minute = now.getHours() * 60 + now.getMinutes();
  const asked = question.slice(-600);
  const day = asked.match(/前天|昨天|昨日|昨晚|昨早|明天|明早|明晚|后天/)?.[0];
  const offset = day ? day === "前天" ? -2 : day.startsWith("昨") ? -1 : day === "后天" ? 2 : 1 : 0;
  const target = new Date(now);
  target.setDate(target.getDate() + offset);
  const targetDate = formatIsoDate(target);
  const thisWeek = getWeekStartIso(now);
  const otherWeek = getWeekStartIso(target);
  const items = readWeek(store, "character", ownerId, thisWeek, rules)?.items ?? [];
  const daily = items.filter(i => i.date === today);
  const active = daily.filter(i => timeToMinutes(i.startTime) <= minute && minute < timeToMinutes(i.endTime));
  const past = daily.filter(i => timeToMinutes(i.endTime) <= minute).sort((a, b) => a.endTime.localeCompare(b.endTime));
  const future = daily.filter(i => timeToMinutes(i.startTime) > minute);
  const requested = offset ? (thisWeek === otherWeek ? items :
    readWeek(store, "character", ownerId, otherWeek, rules)?.items ?? []).filter(i => i.date === targetDate) : [];
  const clean = (text: string, limit: number) => {
    const value = text.replace(/[\r\n<>]+/g, " ").trim();
    return value.length > limit ? value.slice(0, limit) + "…" : value;
  };
  const period = (item: CalendarScheduleItem) => {
    const hour = Math.floor(timeToMinutes(item.startTime) / 60);
    return hour < 6 ? "凌晨" : hour < 9 ? "早上" : hour < 12 ? "上午" : hour < 14 ? "中午" :
      hour < 18 ? "下午" : hour < 19 ? "傍晚" : "晚上";
  };
  const describe = (item: CalendarScheduleItem) => {
    const place = item.location && item.location !== "无" ? " @" + clean(item.location, 32) : "";
    return clean(item.title, 64) + place;
  };
  const wantsTime = /几点|什么时间|什么时候|具体时间|多久/.test(asked);
  const plan = (item: CalendarScheduleItem) =>
    ((wantsTime && item.date === targetDate) || (item.source === "appointment" && item.date >= today) ? item.startTime : period(item)) + " " + describe(item);
  // Keep the last activity and favor earlier items named in the question over unrelated ones.
  const relevant = (rows: CalendarScheduleItem[]) => {
    if (rows.length <= 4) return rows;
    const named = rows.filter(i => {
      for (let j = 1; j < i.title.length; j++) {
        if (asked.includes(i.title.slice(j - 1, j + 1))) return true;
      }
      return false;
    });
    const matches = rows.filter(i => asked.includes(period(i)));
    const chosen = new Set([rows === past ? rows[rows.length - 1] : rows[0], ...named, ...matches, ...(rows === past ? rows.slice(-4).reverse() : rows)]);
    const keep = [...chosen].slice(0, 4);
    return rows.filter(i => keep.includes(i));
  };
  const next = !offset && wantsTime ? relevant(future) : future.filter(i => i.source === "appointment" || i === future[0]).slice(0, 3);
  return {
    current: active.slice(0, 3).map(i => wantsTime && !offset ? i.startTime + "–" + i.endTime + " " + describe(i) : describe(i)).join("；") || "无",
    background: [
      ...(past.length ? ["今天早些时候原定：" + relevant(past).map(i => (wantsTime && !offset ? i.startTime : period(i)) + " " + describe(i)).join("；")] : []),
      ...(requested.length ? [targetDate + " " + getWeekdayLabel(targetDate) + " 原定：" + relevant(requested).map(plan).join("；")] : []),
    ].join("\n"),
    upcoming: next.map(plan).join("；"),
  };
}

export function getCurrentCalendarScheduleForPrompt(
  ownerType: CalendarOwnerType,
  ownerId: string,
  now = new Date(),
): string {
  const date = formatIsoDate(now);
  const weekStart = getWeekStartIso(now);
  const currentMinute = now.getHours() * 60 + now.getMinutes();
  const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  if (!plan) return "无";

  const activeItems = sortScheduleItems(plan.items).filter(item => {
    if (item.date !== date) return false;
    const start = timeToMinutes(item.startTime);
    const end = timeToMinutes(item.endTime);
    if (Number.isNaN(start) || Number.isNaN(end)) return false;
    return start <= currentMinute && currentMinute < end;
  });

  if (activeItems.length === 0) return "无";
  return activeItems.map(formatCalendarScheduleItemForPrompt).join("；");
}

export function buildCalendarScheduleMarker(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  omitGenerated = false,
): string {
  const ownerLabel = ownerType === "user" ? "用户" : "角色";
  return [
    `当前查看周起始日期：${weekStart}`,
    `${ownerLabel}本周日程：`,
    formatCalendarScheduleForPrompt(ownerType, ownerId, weekStart, omitGenerated),
  ].join("\n");
}

export function normalizeGeneratedScheduleItems(
  rawItems: Array<{
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    title: string;
    emoji?: string;
    colorKey?: CalendarColorKey;
  }>,
): CalendarScheduleItem[] {
  const now = new Date().toISOString();
  return sortScheduleItems(
    rawItems
      .map(item => ({
        id: `calendar_item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        date: item.date,
        weekday: getWeekdayLabel(item.date),
        startTime: normalizeTime(item.startTime) || item.startTime,
        endTime: normalizeTime(item.endTime) || item.endTime,
        location: item.location.trim(),
        title: item.title.trim(),
        emoji: sanitizeScheduleEmoji(item.emoji),
        colorKey: isCalendarColorKey(item.colorKey) ? item.colorKey : pickScheduleColorKey(item.startTime),
        source: "generated" as const,
        createdAt: now,
        updatedAt: now,
      }))
      .filter(item => isCalendarTimeRangeAllowed(item.startTime, item.endTime)),
  );
}

export async function calendarStoreCurrent() {
  // Another tab may have completed the week while this one was asleep.
  const disk = await kvReadPersisted(STORAGE_KEY);
  return !disk || disk === kvGet(STORAGE_KEY);
}

export function cloneWeekPlanWithManualEdits(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  generatedItems: CalendarScheduleItem[],
  markWeekly = true,
): CalendarWeekPlan {
  const store = loadStore();
  const plan = writableWeek(store, ownerType, ownerId, weekStart);
  const protectedItems = plan.items;
  // Also reserve the original slots of moved/cancelled routines during regeneration.
  const rules = ownerType === "character" ? store.routines?.filter(r => r.ownerId === ownerId) ?? [] : [];
  const existing = [...protectedItems, ...expandRoutines(rules, weekStart)];
  const occupied = [...existing, ...(plan.released ?? [])];
  const fresh: CalendarScheduleItem[] = [];
  const names = new Set(existing.map(i => i.date + ":" + i.title.trim()));
  for (const item of generatedItems) {
    const name = item.date + ":" + item.title.trim();
    if (item.source !== "generated" || names.has(name) || occupied.some(other =>
      other.date === item.date && other.startTime < item.endTime && item.startTime < other.endTime)) continue;
    fresh.push(item);
    occupied.push(item);
    names.add(name);
  }
  if (markWeekly) plan.generatedAt = plan.updatedAt;
  if (!markWeekly && !fresh.length) return readWeek(store, ownerType, ownerId, weekStart, rules)!;
  plan.items = sortScheduleItems([...protectedItems, ...fresh]);
  saveStore(store);
  return readWeek(store, ownerType, ownerId, weekStart, rules)!;
}

export function validateScheduleDraft(item: {
  date: string;
  startTime: string;
  endTime: string;
  location: string;
  title: string;
}): string | null {
  const start = normalizeTime(item.startTime);
  const end = normalizeTime(item.endTime);
  if (!item.date || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return "请选择日期";
  if (!start || !end) return "请输入正确的时间格式";
  if (start >= end) return "结束时间需要晚于开始时间";
  if (!item.title.trim()) return "请输入事项";
  return null;
}

export function getCalendarOwnerLabel(ownerType: CalendarOwnerType, ownerName: string): string {
  return ownerType === "user" ? `${ownerName}的日程` : `${ownerName}的日程`;
}

export function getCalendarOwnerKey(ownerType: CalendarOwnerType, ownerId: string): string {
  return getOwnerStorageKey(ownerType, ownerId);
}
