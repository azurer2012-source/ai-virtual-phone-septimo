import { trackCalendarTask, type CalendarTask } from "./chat-diagnostic-trace";
import { deleteCalendarScheduleItem, loadCalendarConfig, loadCalendarWeekPlan, upsertCalendarScheduleItem } from "./calendar-storage";
import { formatIsoDate, getWeekDates, getWeekStartIso, normalizeTime, parseIsoDate } from "./calendar-utils";
import type { ChatMessage } from "./chat-storage";
import type { ChatOfflineTurn } from "./chat-offline-storage";

type Line = { id: string; role: "user" | "assistant"; text: string; at: string };
type Read = () => Line[];
const enabled = (id: string) => loadCalendarConfig().chatSyncOwners?.includes(id);
const week = (date: string) => getWeekStartIso(parseIsoDate(date));
const limit = (text: string) => text.trim().slice(-900);

export function onlineLines(messages: ChatMessage[]): Line[] {
  return messages.flatMap(m => {
    if ((m.role !== "assistant" && m.role !== "user") || m.isRetracted || m.status === "failed" ||
      (m.origin && m.origin !== "chat") || (m.mediaType && !["quote", "audio"].includes(m.mediaType)) ||
      !m.content.trim()) return [];
    return [{ id: m.id, role: m.role, text: limit(m.content), at: m.createdAt }];
  }).slice(-12);
}

export function offlineLines(turns: ChatOfflineTurn[]): Line[] {
  return turns.slice(-3).flatMap(t => [
    { id: t.id + ":user", role: "user" as const, text: limit(t.userContent), at: t.createdAt },
    { id: t.id, role: "assistant" as const, text: limit(t.assistantContent), at: t.createdAt },
  ]);
}

function candidate(recent: string, context: string) {
  const change = /改约|改期|推迟|提前到|改[到成在]|挪[到至]|延期|取消|不去了|不去啦|不见了吧|另约|爽约|不来了|照旧|约好了|说定了|就这么定/;
  const time = /明[天早晚午日]|后天|今晚|今天|今早|下周|下星期|(?:周|星期|礼拜)[一二三四五六日天]|[零一二三四五六七八九十两\d]+[点时号日]|[0-9]{1,2}[:：]\d\d/;
  const intent = /约|一起|见面|碰头|出发|到时|届时|等你|找你|过来|安排|打算|准备|计划|我要|我会|我们去|来接|开会|共读|读[书诗]|看电影|上课|记得|记下|提醒|不见不散/;
  const confirmed = /没问题|好[啊呀的]|可以|那就|行[啊吧]|准时|不见不散|^[好行][。！\s]*$/m.test(recent);
  const precise = /[零一二三四五六七八九十两\d]+点|\d{1,2}[:：]\d\d/.test(context);
  return change.test(recent) || (time.test(recent) && intent.test(recent)) ||
    (confirmed && precise && time.test(context));
}

function snapshot(owner: string, now: Date) {
  const today = formatIsoDate(now);
  const monday = week(today);
  const sunday = getWeekDates(monday)[6];
  const next = getWeekDates(sunday)[1];
  const items = [monday, next].flatMap(w => loadCalendarWeekPlan("character", owner, w)?.items ?? [])
    .filter(i => i.date >= today);
  return { today, through: getWeekDates(next)[6], items };
}

const clock = (date: Date) => date.toTimeString().slice(0, 5);
const editCue = /改|调到|挪|推迟|提前|延[后期]|换|取消|不[见去了来]|算了|另约|作废|下次再/;

export async function syncCalendar(owner: string, read: Read, first: string,
  extract: (owner: string, data: string, task: CalendarTask) => Promise<string>, trigger: "online" | "offline" = "online") {
  if (!enabled(owner)) return;
  const lines = read();
  const index = lines.findIndex(m => m.id === first);
  if (index < 0 || lines.at(-1)?.role !== "assistant") return;
  const fresh = lines.slice(index);
  const recent = fresh.map(m => m.text).join("\n");
  if (!candidate(recent, lines.slice(Math.max(0, index - 2)).map(m => m.text).join("\n"))) return;
  return trackCalendarTask(owner, trigger, async task => {
    const now = new Date();
    const state = snapshot(owner, now);
    const { items, today, through } = state;
    const raw = await extract(owner, JSON.stringify({
      today, time: clock(now), through,
      calendar: items.map(({date, startTime, endTime, title, location, source}, i) =>
        ({ target: i + 1, date, startTime, endTime, title, location, source })),
      chat: lines.map(({role, text, at}, i) => ({ role, text, at, new: i >= index })),
    }), task);
    if (!enabled(owner)) { task.state = "stale"; return; }
    task.state = "invalid";
    let change;
    try { change = JSON.parse(raw); } catch { return; }
    if (change === null) { task.state = "unchanged"; return; }
    const { action, target, quote, date, startTime, endTime, title, location } = change;
    if (!["add", "move", "cancel"].includes(action) || !Number.isInteger(target) ||
        typeof quote !== "string" || quote.trim().length < 2 || !fresh.some(m => m.text.includes(quote))) return;
    const current = new Date();
    task.state = "stale";
    if (JSON.stringify(lines) !== JSON.stringify(read()) ||
        JSON.stringify(state) !== JSON.stringify(snapshot(owner, current))) return;
    task.state = "protected";
    const old = items[target - 1];
    if (action === "add") {
      if (target !== 0 || /取消|改约|改期|改到|推迟|延期|挪到/.test(recent) ||
          (editCue.test(recent) && items.some(i => i.title === title))) return;
    } else if (!old || old.source === "manual" || !editCue.test(recent) ||
      (old.date === today && old.endTime <= clock(current))) return;

    if (action === "cancel") {
      if (!/取消|不[见去来办读]|算了|作废|下次再|改天再/.test(recent)) return;
      deleteCalendarScheduleItem("character", owner, week(old.date), old.id);
    } else {
      if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date) || date < today || date > through ||
          formatIsoDate(parseIsoDate(date)) !== date ||
          typeof startTime !== "string" || normalizeTime(startTime) !== startTime ||
          typeof endTime !== "string" || normalizeTime(endTime) !== endTime || startTime >= endTime ||
          (date === today && startTime <= clock(current)) ||
          typeof title !== "string" || !title.trim() || title.length > 64 ||
          typeof location !== "string" || location.length > 48 || /[\r\n<>]/.test(title + location)) return;
      if (items.some(i => i.id !== old?.id && i.date === date &&
          i.startTime < endTime && startTime < i.endTime)) return;
      upsertCalendarScheduleItem("character", owner, week(date), {
        ...old, date, weekday: undefined, startTime, endTime, title, location, source: "appointment",
      });
    }
    task.state = action === "cancel" ? "cancelled" : action === "move" ? "moved" : "added";
    task.count = 1;
    window.dispatchEvent(new CustomEvent("calendar-updated"));
  });
}

const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; first: string }>();

/** Only called after a visible private reply is saved. No polling or persistent transcript. */
export function queueCalendarSync(owner: string, key: string, read: Read) {
  if (!enabled(owner)) return;
  const lines = read();
  const last = lines.at(-1);
  if (!last || last.role !== "assistant") return;
  let start = lines.length - 1;
  while (start > 0 && lines[start - 1].role === "assistant") start--;
  while (start > 0 && lines[start - 1].role === "user") start--;
  const prior = pending.get(key);
  if (prior) clearTimeout(prior.timer);
  const first = prior && lines.some(l => l.id === prior.first) ? prior.first : lines[start].id;
  const saved = JSON.stringify(lines);
  const timer = setTimeout(() => {
    pending.delete(key);
    void syncCalendar(owner, () => {
      const current = read();
      return JSON.stringify(current) === saved ? current : [];
    }, first, async (id, data, task) => (await import("./calendar-engine")).extractCalendarChange(id, data, task),
      key.startsWith("offline:") ? "offline" : "online")
      .catch(() => console.warn("[Calendar] 私聊日程未更新，保留原安排"));
  }, 15000);
  pending.set(key, { timer, first });
}
