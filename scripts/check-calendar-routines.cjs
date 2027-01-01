// Run from the project root. The calendar uses only a mock KV and a fixed local clock.
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("fs");
const Module = require("module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (id, ...args) {
  return resolve.call(this, id.startsWith("@/") ? process.cwd() + "/" + id.slice(2) : id, ...args);
};
require.extensions[".ts"] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, file);
const DateImpl = Date;
let day = "2026-12-24";
global.Date = class extends DateImpl {
  constructor(...args) { super(...(args.length ? args : [day + "T11:00:00"])); }
};
global.window = {};
global.fetch = () => { throw Error("Network disabled"); };
const key = "ai_phone_calendar_plans_v1";
let raw = JSON.stringify({ plans: [], extension: 1 });
let config = '{"autoGenerateEnabled":true}';
require.cache[require.resolve("../lib/kv-db")] = { exports: {
  registerKvMigration() {},
  kvReadPersisted: async () => raw,
  kvGet(k) { if (k === "ai_phone_calendar_config_v1") return config; assert.equal(k, key); return raw; },
  kvSet(k, value) { assert.equal(k, key); raw = value; },
}};
const s = require("../lib/calendar-storage");
const { groupRoutineDrafts, routineConflict } = require("../lib/calendar-routines");
const { getWeekStartIso, parseIsoDate } = require("../lib/calendar-utils");
const week = date => getWeekStartIso(parseIsoDate(date));
const owner = ["character", "actor"];
const first = "2026-12-21", next = "2026-12-28";
const read = date => s.loadCalendarWeekPlan(...owner, week(date))?.items.filter(i => i.date === date) ?? [];
const rule = { id: "library", days: [3, 7], startTime: "09:00", endTime: "10:00", title: "整理文献", location: "馆内", colorKey: "blue" };
const manual = { title: "约定", date: day, location: "家", startTime: "19:00", endTime: "20:00", source: "manual" };
s.upsertCalendarScheduleItem(...owner, first, manual);
s.upsertCalendarScheduleItem("user", "self", first, manual);
const legacy = JSON.parse(raw).plans;
s.saveCharacterRoutines("actor", [rule], []);
assert.deepEqual(JSON.parse(raw).plans, legacy);
assert.equal(JSON.parse(raw).extension, 1);
const snapshot = raw;
assert.equal(read("2026-12-23").length, 0);
const sunday = read("2026-12-27")[0];
assert.equal(sunday.source, "routine");
assert.equal(read(sunday.date)[0].id, sunday.id);
assert.equal(read("2027-01-03")[0].title, rule.title);
assert.equal(read("2029-01-07")[0].title, rule.title);
assert.equal(s.loadCalendarWeekPlan("character", "other", first), null);
assert.equal(s.loadCalendarWeekPlan("user", "self", first).items.length, 1);
assert.equal(s.loadOwnerCalendarPlans(...owner, { from: parseIsoDate(next), to: parseIsoDate("2027-01-10") }).length, 3);
assert.equal(raw, snapshot);
assert.throws(() => s.saveCharacterRoutines("actor", [], []), /已有变化/);
assert.ok(routineConflict([rule, { ...rule, id: "overlap" }]));
assert.ok(routineConflict([{ ...rule, days: [] }]));
assert.ok(routineConflict([{ ...rule, endTime: "08:00" }]));
assert.equal(raw, snapshot);
const active = t => s.getCurrentCalendarScheduleForPrompt(...owner, new Date(t));
assert.match(active("2026-12-27T09:00"), /整理文献/);
assert.equal(active("2026-12-27T10:00"), "无");
s.upsertCalendarScheduleItem(...owner, next, { ...sunday, date: next, source: "manual", weekday: undefined });
assert.equal(read(sunday.date).length, 0);
assert.equal(read(next)[0].id, sunday.id);
assert.equal(read(next)[0].weekday, "周一");
assert.equal(read("2027-01-03")[0].title, rule.title);
s.deleteCalendarScheduleItem(...owner, next, sunday.id);
assert.equal(read(next).length, 0);
assert.equal(read(sunday.date).length, 0);
const wed = read("2026-12-30")[0];
s.deleteCalendarScheduleItem(...owner, next, wed.id);
const extra = { ...manual, date: "2026-12-31", source: "appointment" };
s.upsertCalendarScheduleItem(...owner, next, extra);
const generated = s.normalizeGeneratedScheduleItems([wed, { ...wed, date: "2027-01-03" }, extra, { ...manual, date: next }]);
for (let i = 0; i < 2; i++) s.cloneWeekPlanWithManualEdits(...owner, next, generated);
assert.equal(read(wed.date).length, 0);
assert.equal(read("2027-01-03").length, 1);
assert.equal(read(extra.date)[0].source, "appointment");
assert.equal(read(next).length, 1);
assert.equal(read(next)[0].source, "generated");
assert.ok(!JSON.parse(raw).plans.some(p => p.items.some(i => i.source === "routine")));
assert.deepEqual(groupRoutineDrafts([sunday, wed, wed])[0].days.sort(), [3, 7]);
assert.equal(read("2027-01-06")[0].title, rule.title);
day = "2027-01-07";
s.saveCharacterRoutines("actor", [{ ...rule, title: "修复手稿" }], s.loadCharacterRoutines("actor"));
assert.equal(read("2027-01-06")[0].title, rule.title);
assert.equal(read("2027-01-10")[0].title, "修复手稿");
s.saveCharacterRoutines("actor", [], s.loadCharacterRoutines("actor"));
assert.equal(read("2027-01-06")[0].title, rule.title);
assert.equal(read("2027-01-10").length, 0);
assert.deepEqual(JSON.parse(raw).plans.find(p => p.ownerType === "user"), legacy[1]);
// Sunday → Monday, including a late appointment after ordinary activities.
const when = new Date("2027-01-10T15:00");
const summary = question => s.privateChatSchedule("actor", when, question);
assert.deepEqual(summary(), { current: "无", background: "", upcoming: "" });
function add(date, title, source, startTime = "15:00", endTime = "16:00") {
  s.upsertCalendarScheduleItem(...owner, week(date), { date, title, source, location: "无", startTime, endTime });
}
add("2027-01-10", "已结束", "manual", "13:00", "15:00");
add("2027-01-10", "当前活动", "manual");
add("2027-01-11", "下一项", "generated");
add("2027-01-12", "普通事务", "generated");
add("2027-01-13", "旧约定", "appointment");
add("2027-01-16", "周末读诗", "manual");
add("2027-01-17", "窗口之外", "appointment");
add("2027-01-10", "散步", "generated", "18:00", "19:00");
add("2027-01-10", "凉亭共读", "appointment", "21:30", "22:30");
add("2027-01-10", "修理旧相机", "generated", "14:00", "14:45");
for(let hour=8;hour<13;hour++) add("2027-01-10","上午事项"+hour,"generated",String(hour).padStart(2,"0")+":00",String(hour).padStart(2,"0")+":30");
const before = raw;
assert.match(summary().current, /当前活动/);
assert.doesNotMatch(summary().current, /已结束/);
assert.match(summary().background,/下午 修理旧相机/);
assert.ok(!summary().background.includes("上午事项8"));
assert.match(summary().upcoming,/傍晚 散步.*21:30 凉亭共读/);
assert.doesNotMatch(JSON.stringify(summary()),/18:00|下一项|旧约定|周末读诗/);
assert.match(summary("明天几点有安排").background,/2027-01-11 周一.*15:00 下一项/);
assert.match(s.privateChatSchedule("actor",new Date("2027-01-11T10:00"),"昨天相机修得怎么样").background,/2027-01-10.*修理旧相机/);
assert.doesNotMatch(s.privateChatSchedule("actor",new Date("2027-01-11T10:00")).background,/修理旧相机/);
assert.doesNotMatch(summary().upcoming, /普通事务|窗口之外/);
assert.equal(s.privateChatSchedule("other", when).current, "无");
assert.equal(raw, before);
const event = read("2027-01-13")[0];
s.upsertCalendarScheduleItem(...owner, week(event.date), { ...event, title: "改约后", date: "2027-01-14", weekday: undefined });
const thursday = () => s.privateChatSchedule("actor", new Date("2027-01-14T09:00"));
assert.match(thursday().upcoming, /改约后/);
assert.doesNotMatch(thursday().upcoming, /旧约定/);
s.deleteCalendarScheduleItem(...owner, week(event.date), event.id);
assert.doesNotMatch(thursday().upcoming, /改约后/);
console.log("PASS calendar recurrence, isolation, legacy, history, cross-week edit, cancellation, generation and prompts");

async function chatChanges() {
  const { syncCalendar, onlineLines, offlineLines } = require("../lib/calendar-chat-sync");
  day = "2026-12-25";
  raw = '{"plans":[]}';
  window.dispatchEvent = () => {};
  const lines = offlineLines([{ id: "reply", userContent: "周日晚上七点一起读诗吧", assistantContent: "好，周日七点见。", reasoningText: "secret" }]);
  assert(!JSON.stringify(lines).includes("secret"));
  assert.equal(onlineLines([{role:"tool"}, {role:"assistant", mediaType:"tool_result"}, {role:"user", isRetracted:true}]).length, 0);
  let calls = 0;
  const change = { action: "add", target: 0, date: "2026-12-27", startTime: "19:00", endTime: "20:00",
    title: "读诗", location: "书房", quote: "周日七点见" };
  const run = (patch = {}, during = () => {}) => syncCalendar("actor", () => lines, lines[0].id, async (ownerId, payload) => {
    calls++;
    assert.equal(ownerId, "actor");
    assert(!payload.includes("secret"));
    during();
    return JSON.stringify({ ...change, ...patch });
  });
  await run();
  assert.equal(calls, 0, "legacy switch must not enable paid requests");
  config = '{"chatSyncOwners":["actor"]}';
  await run({ quote: "伪造原文" });
  await run({ date: "2027-02-03" });
  await run({ startTime: "26:00" });
  assert.equal(read(change.date).length, 0);
  await run();
  const id = read(change.date)[0].id;
  await run();
  assert.equal(read(change.date).length, 1);
  lines[0].text = "把周日的读诗改到周一晚上吧";
  lines[1].text = "改到周一七点见。";
  const move = { action:"move", target:1, date:"2026-12-28", quote:"改到周一" };
  await run(move);
  assert.equal(read(change.date).length, 0);
  assert.equal(read(move.date)[0].id, id);
  lines[0].text = "取消读诗";
  lines[1].text = "好的，取消了";
  const cancel = { action:"cancel", target:1, quote:"取消了" };
  await run(cancel);
  assert.equal(read(move.date).length, 0);
  for (const date of [change.date,move.date]) {
    s.cloneWeekPlanWithManualEdits(...owner, week(date), [{ ...change, date, source:"generated" }]);
    assert.equal(read(date).length, 0);
  }
  s.saveCharacterRoutines("actor", [rule], []);
  await run(cancel);
  assert.equal(read(change.date).length, 0);
  assert.equal(read("2027-01-03").length, 1);
  s.upsertCalendarScheduleItem(...owner, first, { ...manual, date: change.date });
  await run(cancel);
  assert.equal(read(change.date)[0].source, "manual");
  await run({ ...cancel, target:2 }, () => s.upsertCalendarScheduleItem(...owner, next, {...manual,date:move.date}));
  assert.equal(read("2026-12-30").length, 1);
  const count = calls;
  lines[0].text = "今天好冷啊";
  lines[1].text = "确实。";
  await run();
  assert.equal(calls, count);
  // Exercise the debounced entry through the real binding resolver and a synthetic transport.
  const mock = (name, exports) => { require.cache[require.resolve("../lib/" + name)] = { exports }; };
  for (const name of ["memory-storage","memory-service","memory-injector","short-term-assembler","custom-sticker-storage","llm-prompt-assembler"]) mock(name, {});
  mock("character-storage", { loadCharacters: () => [{id:"actor", name:"测试角色"}] });
  mock("settings-storage", {
    loadBindingConfig: () => ({}),
    resolveBinding(_, id, app) { assert.equal(id,"actor"); assert.equal(app,"calendar"); return {apiConfigId:"bound"}; },
    loadApiConfigs: () => [{id:"other"},{id:"bound"}],
  });
  let requests = 0, payload, reason;
  let answer = { ...change, date:"2026-12-26", quote:"周六七点见" };
  mock("chat-engine", { sendLLMRequest: async (api,preset,messages,regexes,meta,options) => {
    assert.equal(api.id,"bound");
    assert.equal(options.appId,"calendar");
    assert.equal(messages.length,2);
    assert(!messages[1].content.includes("secret"));
    requests++;
    payload = JSON.parse(messages[1].content);
    reason = options.backgroundTask.reason;
    return JSON.stringify(answer);
  }});
  const { queueCalendarSync } = require("../lib/calendar-chat-sync");
  const turns = onlineLines([{role:"user",id:"u",content:"周六一起读诗吧",rawResponseText:"secret"},
    {role:"assistant",id:"a",content:"好，周六七点见",reasoningText:"secret"}]);
  let now = 0;
  const timers = new Map();
  const original = { setTimeout, clearTimeout };
  const minute = 60000;
  const tick = async ms => {
    const end = now + ms;
    while (timers.size) {
      const [fn, at] = [...timers].sort((a,b)=>a[1]-b[1])[0];
      if (at > end) break;
      timers.delete(fn);
      now = at;
      await fn();
    }
    now = end;
  };
  const enqueue = (user, reply, channel = "online:test") => {
    const id = String(turns.length);
    turns.push({role:"user",id:"u"+id,text:user},{role:"assistant",id:"a"+id,text:reply});
    queueCalendarSync("actor", channel, () => turns);
  };
  global.setTimeout = (fn, ms) => { timers.set(fn,now+ms); return fn; };
  global.clearTimeout = fn => timers.delete(fn);
  Date.now = () => now;
  try {
    queueCalendarSync("actor", "online:test", () => turns);
    queueCalendarSync("actor", "online:test", () => turns);
    await tick(4*minute);
    assert.equal(requests,0);
    await tick(minute);
    assert.equal(requests,1);
    assert.match(reason,/七点.*读诗|七点.*一起/);
    assert.equal(read("2026-12-26")[0].source,"appointment");
    for (const text of ["今天我会早点睡","今晚一起读诗吧","我记得你今天说过这句话","今天准备做什么呀","一切照旧","取消订阅"]) enqueue(text,"嗯。");
    enqueue("把椅子挪到窗边","今晚九点一起看书，椅子放好了。","offline:test");
    enqueue("今晚九点共读用的椅子挪到窗边","好。","offline:test");
    enqueue("我们提前到凉亭了","九点半一起共读，表不用改。","offline:test");
    assert.equal(timers.size,0);
    enqueue("周日晚上九点一起读诗吧","周日九点见");
    for(let i=0;i<15;i++) enqueue("普通闲聊","嗯。");
    enqueue("周一晚上八点一起看电影","周一八点见");
    answer = [{...change,startTime:"21:00",endTime:"22:00",quote:"周日九点见"},{...change,date:"2026-12-28",startTime:"20:00",endTime:"21:00",title:"看电影",quote:"周一八点见"}];
    await tick(29*minute);
    assert.equal(requests,1);
    await tick(minute);
    assert.equal(requests,2);
    assert.equal(read(change.date).some(i=>i.source==="appointment"),true);
    assert.equal(read("2026-12-28").some(i=>i.title==="看电影"),true);
    assert(payload.chat.length<=8);
    assert(payload.chat.filter(m=>m.text==="普通闲聊").every(m=>!m.new));
    assert.equal(read(change.date).find(i=>i.startTime==="19:00").source,"manual");
    answer = null;
    enqueue("取消读诗","好的，取消了","offline:test");
    await tick(15000);
    assert.equal(requests,3);
    assert.match(reason,/取消/);
    enqueue("明天晚上八点一起开会","明天八点见");
    await tick(29*minute);
    assert.equal(requests,3);
    await tick(minute);
    assert.equal(requests,4);
    enqueue("周三九点一起开会","好");
    await tick(59*minute);
    assert.equal(requests,4);
    await tick(minute);
    assert.equal(requests,5);
    enqueue("周三十点一起开会","好");
    await tick(119*minute);
    assert.equal(requests,5);
    await tick(minute);
    assert.equal(requests,6);
    enqueue("把共读挪到周四九点","好，周四见","offline:test");
    await tick(15000);
    assert.equal(requests,7);
    assert.match(reason,/挪到/);
    enqueue("读诗改到周四","改到周四九点");
    turns.pop();
    await tick(15000);
    assert.equal(requests,7);
    enqueue("明天晚上八点见","不见不散");
    assert.equal(timers.size,1);
    require("../lib/calendar-chat-sync").clearCalendarSync("actor");
    assert.equal(timers.size,0);
    enqueue("周四十点一起开会","好");
    config = "{}";
    await tick(125*minute);
    assert.equal(requests,7);
  } finally { Object.assign(global,original); delete Date.now; }
  await weekly();
  console.log("PASS chat opt-in, filtering, add, duplicate, cross-week move, cancel, weekly refresh, single occurrence, manual and concurrent edits, 5-minute batching, multiple appointments, shared 30/60/120-minute cooldown, urgent changes, retraction, reasons, API binding and disable");
}
async function weekly() {
  const lib = name => require.cache[require.resolve("../lib/" + name)].exports;
  Object.assign(lib("settings-storage"), { loadPresets:()=>[],loadWorldBooks:()=>[],loadRegexes:()=>[],resolveUserIdentity:()=>({}) });
  lib("memory-storage").loadMemoryConfig=()=>({});
  Object.assign(lib("memory-service"), {retrieveCoreMemoriesForPrompt:async()=>[],retrieveMemoriesForPrompt:async()=>[]});
  Object.assign(lib("memory-injector"),{formatCoreMemories:()=>"",formatLongTermMemories:()=>""});
  Object.assign(lib("custom-sticker-storage"),{getCustomStickerNames:()=>"",getCustomStickerExample:()=>""});
  lib("short-term-assembler").prepareShortTermContext=()=>({});
  lib("llm-prompt-assembler").assemblePromptPayload=input=>[{role:"system",content:input.scheduleSummary}];
  let calls=0;
  let answer = ["2026-12-24|周四|09:00|11:00|家|无|已过去","2026-12-26|周六|09:00|11:00|家|无|查阅译本",
    "2026-12-26|周六|09:30|12:00|家|无|冲突","2026-12-26|周六|16:00|17:00|家|无|查阅译本"].join("\n");
  let payload;
  lib("chat-engine").sendLLMRequest=async (api,preset,messages,regexes,meta,options)=>{
    assert.equal(api.id,"bound");
    payload=messages.map(m=>m.content).join("\n");
    assert.ok(options.backgroundTask);
    calls++;
    return answer;
  };
  const { startCalendarWeeklyService } = require("../lib/calendar-weekly-service");
  const { generateWeeklyCalendarSchedule } = require("../lib/calendar-engine");
  global.window = new EventTarget();
  global.document = Object.assign(new EventTarget(),{visibilityState:"visible"});
  const settle = () => new Promise(resolve=>setImmediate(resolve));
  raw='{"plans":[]}';
  config='{"chatSyncOwners":["actor"]}';
  let stop=startCalendarWeeklyService();
  try {
    await settle();
    assert.equal(calls,0);
    const before=answer;
    answer="无需补充";
    await generateWeeklyCalendarSchedule(...owner,first);
    assert.equal(s.loadCalendarWeekPlan(...owner,first),null);
    assert.equal(calls,1);
    answer=before;
    calls=0;
    config='{"weeklyOwners":["actor"]}';
    window.dispatchEvent(new Event("calendar-weekly-enabled"));
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.equal(calls,1);
    assert.match(payload,/个人计划/);
    assert.equal(read(day).length,0);
    const original=read("2026-12-26");
    assert.equal(original.length,1);
    stop();
    stop=startCalendarWeeklyService();
    await settle();
    assert.equal(calls,1);
    const retry=await generateWeeklyCalendarSchedule(...owner,first);
    assert.equal(retry.items.length,0);
    assert.match(payload,/查阅译本/);
    assert.deepEqual(read("2026-12-26"),original);
    answer="格式错误";
    day=next;
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.match(payload,/上周计划.*查阅译本/);
    assert.equal(s.loadCalendarWeekPlan(...owner,next),null);
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.equal(calls,3);
    answer="无需补充";
    stop();
    stop=startCalendarWeeklyService();
    await settle();
    assert.ok(s.loadCalendarWeekPlan(...owner,next).generatedAt);
    assert.equal(calls,4);
    console.log("PASS weekly opt-in, startup, foreground, week rollover, history, append-only, no-op, malformed reply and retry");
  } finally { stop(); }
}
chatChanges().catch(error => { console.error(error); process.exitCode = 1; });
