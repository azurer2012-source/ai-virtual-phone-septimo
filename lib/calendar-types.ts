export type CalendarOwnerType = "user" | "character";

export type CalendarColorKey =
  | "blue"
  | "green"
  | "amber"
  | "rose"
  | "violet"
  | "teal"
  | "slate"
  | "lilac";

export type CalendarScheduleItem = {
  id: string;
  date: string;       // YYYY-MM-DD
  weekday: string;    // 周一 ~ 周日
  startTime: string;  // HH:MM
  endTime: string;    // HH:MM
  location: string;
  title: string;
  /** 事项 emoji 图标（可选，一个 emoji） */
  emoji?: string;
  colorKey: CalendarColorKey;
  source: "manual" | "generated" | "routine" | "appointment";
  createdAt: string;
  updatedAt: string;
};

export type RoutineDraft = Pick<CalendarScheduleItem, "title" | "location" | "startTime" | "endTime" | "emoji" | "colorKey"> & {
  id: string;
  /** Monday = 1, Sunday = 7 */
  days: number[];
};

export type CalendarRoutine = RoutineDraft & {
  ownerId: string;
  from: string;
  /** Exclusive. Keep old versions so editing a routine never rewrites past dates. */
  until?: string;
  updatedAt: string;
};

export type CalendarWeekPlan = {
  id: string;
  ownerType: CalendarOwnerType;
  ownerId: string;
  weekStart: string; // YYYY-MM-DD, Monday
  items: CalendarScheduleItem[];
  /** Original occurrence IDs, even when the replacement lives in a different week. */
  skipped?: string[];
  /** Slots vacated by cancellations and moves, excluded from weekly AI suggestions. */
  released?: Pick<CalendarScheduleItem, "date" | "startTime" | "endTime">[];
  generatedAt?: string;
  updatedAt: string;
};
