import type { CalendarRoutine, CalendarScheduleItem, RoutineDraft } from "./calendar-types";
import { getWeekDates, getWeekdayLabel, isCalendarTimeRangeAllowed, parseIsoDate } from "./calendar-utils";

export const routineDay = (date: string) => parseIsoDate(date).getDay() || 7;

export function originalRoutineDate(id?: string) {
  return id?.match(/^routine:[^:]+:(\d{4}-\d{2}-\d{2})$/)?.[1];
}

export function routineConflict(rows: RoutineDraft[], onlyFirst = false): string | undefined {
  const ids = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (!row.title.trim()) return "请输入事项";
    if (!row.days.length || row.days.some(day => !Number.isInteger(day) || day < 1 || day > 7)) return "请选择每周重复的日期";
    if (!isCalendarTimeRangeAllowed(row.startTime, row.endTime)) return "结束时间需要晚于开始时间";
    if (!row.id || row.id.includes(":") || ids.has(row.id)) return "作息编号重复或无效";
    ids.add(row.id);
    const other = rows.slice(index + 1).find(r => r.startTime < row.endTime && row.startTime < r.endTime
      && r.days.some(day => row.days.includes(day)));
    if (other) return "「" + other.title + "」与「" + row.title + "」时间重叠，请调整";
    if (onlyFirst) break;
  }
}

/** Collapse repeated days of an AI example week into editable rules. */
export function groupRoutineDrafts(items: CalendarScheduleItem[]): RoutineDraft[] {
  const rows: RoutineDraft[] = [];
  for (const { id, date, startTime, endTime, title, location, emoji, colorKey } of items) {
    const day = routineDay(date);
    const row = rows.find(r => r.title === title && r.location === location && r.startTime === startTime && r.endTime === endTime);
    if (!row) rows.push({ id, days: [day], startTime, endTime, title, location, emoji, colorKey });
    else if (!row.days.includes(day)) row.days.push(day);
  }
  return rows;
}

export function expandRoutines(rules: CalendarRoutine[], weekStart: string): CalendarScheduleItem[] {
  if (!rules.length) return [];
  const items: CalendarScheduleItem[] = [];
  for (const [index, date] of getWeekDates(weekStart).entries()) {
    for (const rule of rules) {
      if (rule.from > date || (rule.until && date >= rule.until) || !rule.days.includes(index + 1)) continue;
      const { startTime, endTime, title, location, emoji, colorKey, updatedAt } = rule;
      items.push({
        id: "routine:" + rule.id + ":" + date, date, weekday: getWeekdayLabel(date),
        startTime, endTime, title, location, emoji, colorKey, source: "routine", createdAt: updatedAt, updatedAt,
      });
    }
  }
  return items;
}
