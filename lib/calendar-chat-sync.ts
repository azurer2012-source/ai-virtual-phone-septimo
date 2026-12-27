import { trackCalendarTask, type CalendarTask } from "./chat-diagnostic-trace";
import { deleteCalendarScheduleItem, loadCalendarConfig, loadCalendarWeekPlan, upsertCalendarScheduleItem } from "./calendar-storage";
import { formatIsoDate, getWeekDates, getWeekStartIso, normalizeTime, parseIsoDate } from "./calendar-utils";
import type { ChatMessage } from "./chat-storage";
import type { ChatOfflineTurn } from "./chat-offline-storage";

type Line = { id: string; role: "user" | "assistant"; text: string; at: string; contextOnly?: boolean };
type Read = (wide?: boolean) => Line[];
const enabled = (id: string) => loadCalendarConfig().chatSyncOwners?.includes(id);
const week = (date: string) => getWeekStartIso(parseIsoDate(date));
const limit = (text: string) => text.trim().slice(-900);

export function onlineLines(messages: ChatMessage[], count = 12): Line[] {
  return messages.flatMap(m => {
    if ((m.role !== "assistant" && m.role !== "user") || m.isRetracted || m.status === "failed" ||
      (m.origin && m.origin !== "chat") || (m.mediaType && !["quote", "audio"].includes(m.mediaType)) ||
      !m.content.trim()) return [];
    return [{ id: m.id, role: m.role, text: limit(m.content), at: m.createdAt }];
  }).slice(-count);
}

export function offlineLines(turns: ChatOfflineTurn[], count = 3): Line[] {
  return turns.slice(-count).flatMap(t => [
    { id: t.id + ":user", role: "user" as const, text: limit(t.userContent), at: t.createdAt },
    { id: t.id, role: "assistant" as const, text: limit(t.assistantContent), at: t.createdAt },
  ]);
}

const dateCue = /明[天早晚午日]|后天|今晚|今天|今早|下周|下星期|(?:周|星期|礼拜)[一二三四五六日天]|[零一二三四五六七八九十两\d]+[号日]/;
const timeCue = /(?:[零二三四五六七八九十两\d][一二三四五六七八九]?点(?!儿|点)|(?<=[天日午晚夜里早])一点(?!儿|点)|\d{1,2}[:：]\d\d)/;
const intentCue = /约好|约定|一起|见面|碰头|出发|等你|找你|来接|开会|共读|读[书诗]|看电影|上课|提醒我|记到日历|不见不散|(?<=[点半分\d])见/;
const editSignal = /改约|改期|另约|取消|作废|不去了|不来了|改到|改在|挪到|挪至|调到|推迟|提前到|延期|延后/;
type Reason = { label: string; urgent: boolean };

function candidate(recent: string, context: string): Reason | undefined {
  const edit = recent.match(editSignal)?.[0];
  if (edit === "取消" && /取消(?:订阅|关注|收藏|点赞|屏蔽|置顶|静音|下载|发送|订单)/.test(recent)) return;
  if (edit && (/改约|改期|另约|不去了|不来了/.test(edit) ||
      timeCue.test(context) || intentCue.test(context) ||
      /约会|行程|日程|安排|计划|聚餐|会议|预约|活动|课程|晚餐|午餐|约了/.test(context))) {
    return { label: "变更线索「" + edit + "」", urgent: true };
  }
  const confirmed = /^(?:没问题|好[啊呀的]?|可以|那就这样|行[啊吧]?|准时|不见不散|说定了|就这么定)[。！!\s]*$/m.test(recent);
  // A short confirmation can refer to the immediately preceding proposal.
  const source = timeCue.test(recent) && intentCue.test(recent) ? recent :
    (confirmed || timeCue.test(recent)) ? context : recent;
  const time = source.match(timeCue)?.[0];
  const intent = source.match(intentCue)?.[0];
  if (!time || !intent || (!dateCue.test(source) && !/今晚|晚上|上午|下午|中午|早上|待会|一会儿/.test(source))) return;
  return { label: "时间「" + time + "」＋安排「" + intent.trim() + "」" +
    (confirmed && !timeCue.test(recent) ? "＋本轮确认" : ""), urgent: false };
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
  extract: (owner: string, data: string, task: CalendarTask) => Promise<string>, trigger: "online" | "offline" = "online", reason?: Reason) {
  if (!enabled(owner)) return;
  const lines = read();
  const index = lines.findIndex(m => m.id === first);
  if (index < 0 || lines.at(-1)?.role !== "assistant") return;
  const fresh = lines.slice(index).filter(m => !m.contextOnly);
  const recent = fresh.map(m => m.text).join("\n");
  const cause = reason ?? candidate(recent, lines.slice(Math.max(0, index - 2)).map(m => m.text).join("\n"));
  if (!cause) return;
  return trackCalendarTask(owner, trigger, async task => {
    const now = new Date();
    const state = snapshot(owner, now);
    const { items, today, through } = state;
    const raw = await extract(owner, JSON.stringify({
      today, time: clock(now), through,
      calendar: items.map(({date, startTime, endTime, title, location, source}, i) =>
        ({ target: i + 1, date, startTime, endTime, title, location, source })),
      chat: lines.map(({role, text, at}, i) => ({ role, text, at, new: i >= index && !lines[i].contextOnly })),
    }), task);
    if (!enabled(owner)) { task.state = "stale"; return; }
    task.state = "invalid";
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return task.state; }
    if (parsed === null) { task.state = "unchanged"; return task.state; }
    const changes = Array.isArray(parsed) ? parsed : [parsed];
    if (!changes.length || changes.length > 8) return task.state;
    const current = new Date();
    if (JSON.stringify(lines) !== JSON.stringify(read()) ||
        JSON.stringify(state) !== JSON.stringify(snapshot(owner, current))) {
      task.state = "stale";
      return task.state;
    }
    const touched = new Set<number>();
    const apply = (change: Record<string, unknown>) => {
      task.state = "invalid";
      if (!change || typeof change !== "object") return;
      const { action, target, quote, date, startTime, endTime, title, location } = change;
      if (typeof action !== "string" || !["add", "move", "cancel"].includes(action) ||
          typeof target !== "number" || !Number.isInteger(target) ||
          typeof quote !== "string" || quote.trim().length < 2 || !fresh.some(m => m.text.includes(quote))) return;
      task.state = "protected";
      if (touched.has(target)) return;
      const old = items[target - 1];
      if (action === "add") {
        if (target !== 0 || /取消|改约|改期|改到|推迟|延期|挪到/.test(changes.length > 1 ? quote : recent) ||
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
        if (snapshot(owner, current).items.some(i => i.id !== old?.id && i.date === date &&
            i.startTime < endTime && startTime < i.endTime)) return;
        upsertCalendarScheduleItem("character", owner, week(date), {
          ...old, date, weekday: undefined, startTime, endTime, title, location, source: "appointment",
        });
      }
      task.state = action === "cancel" ? "cancelled" : action === "move" ? "moved" : "added";
      if (target) touched.add(target);
      task.count = (task.count ?? 0) + 1;
    };
    for (const change of changes) apply(change);
    if (task.count) {
      if (changes.length > 1) task.state = "updated";
      window.dispatchEvent(new CustomEvent("calendar-updated"));
    }
    return task.state;
  }, undefined, cause.label);
}

const minute = 60_000;
type Batch = { lines: Line[]; reason: Reason };
type Pending = { owner: string; read: Read; batches: Batch[]; due: number; timer?: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();
const cooldowns = new Map<string, { until: number; misses: number }>();

export function clearCalendarSync(owner: string) {
  for (const [key, job] of pending) {
    if (job.owner !== owner) continue;
    clearTimeout(job.timer);
    pending.delete(key);
  }
}

// Re-read the original turns, dropping retracted or rewritten proposals. Never persist chat excerpts.
function selectTurns(job: Pending) {
  const all = job.read(true);
  const selected = new Set<number>();
  const candidates = new Set<number>();
  let first = all.length;
  let cause: Reason | undefined;
  for (const batch of job.batches) {
    const start = all.findIndex(line => line.id === batch.lines[0].id);
    if (start < 0 || JSON.stringify(all.slice(start, start + batch.lines.length)) !== JSON.stringify(batch.lines)) continue;
    first = Math.min(first, start);
    if (!cause || batch.reason.urgent) cause = batch.reason;
    for (let i = Math.max(0, start - 2); i < start + batch.lines.length; i++) {
      selected.add(i);
      if (i >= start) candidates.add(i);
    }
  }
  return { cause, first: all[first]?.id, lines: all.flatMap((line, i) => selected.has(i) ? [{ ...line, contextOnly: !candidates.has(i) }] : []) };
}

function schedule(key: string, job: Pending) {
  clearTimeout(job.timer);
  const urgent = job.batches.some(b => b.reason.urgent);
  const due = urgent ? job.due : Math.max(job.due, cooldowns.get(job.owner)?.until ?? 0);
  job.timer = setTimeout(async () => {
    if (pending.get(key) !== job) return;
    const { owner } = job;
    if (!enabled(owner)) return clearCalendarSync(owner);
    const { cause, first } = selectTurns(job);
    if (!cause || !first) { pending.delete(key); return; }
    const prior = cooldowns.get(owner);
    if (!cause.urgent && prior && prior.until > Date.now()) {
      job.batches = job.batches.filter(b => !b.reason.urgent);
      return schedule(key, job);
    }
    pending.delete(key);
    // Reserve the shared slot before awaiting the binding, including across online/offline timers.
    const slot = { until: Date.now() + 30 * minute, misses: prior?.misses ?? 0 };
    cooldowns.set(owner, slot);
    try {
      const result = await syncCalendar(owner, () => selectTurns(job).lines, first,
        async (id, data, task) => (await import("./calendar-engine")).extractCalendarChange(id, data, task),
        key.startsWith("offline:") ? "offline" : "online", cause);
      slot.misses = result === "unchanged" ? Math.min(3, slot.misses + 1) : 0;
      if (slot.misses >= 2) slot.until += (slot.misses === 2 ? 30 : 90) * minute;
    } catch { console.warn("[Calendar] 私聊日程未更新，保留原安排"); }
  }, Math.max(0, due - Date.now()));
}

/** Only called after a visible private reply is saved. No polling or persistent transcript. */
export function queueCalendarSync(owner: string, key: string, read: Read) {
  if (!enabled(owner)) return clearCalendarSync(owner);
  const lines = read();
  if (lines.at(-1)?.role !== "assistant") return;
  let start = lines.length - 1;
  while (start > 0 && lines[start - 1].role === "assistant") start--;
  while (start > 0 && lines[start - 1].role === "user") start--;
  const fresh = lines.slice(start);
  const recent = fresh.map(m => m.text).join("\n");
  const reason = candidate(recent, lines.slice(Math.max(0, start - 2)).map(m => m.text).join("\n"));
  if (!reason) return;
  const due = Date.now() + (reason.urgent ? 15_000 : 5 * minute);
  const job: Pending = pending.get(key) ?? { owner, read, batches: [], due };
  job.read = read;
  job.due = Math.min(job.due, due);
  job.batches = job.batches.filter(b => b.lines[0].id !== fresh[0].id);
  job.batches.push({ lines: fresh, reason });
  job.batches = job.batches.slice(-8);
  pending.set(key, job);
  schedule(key, job);
}
