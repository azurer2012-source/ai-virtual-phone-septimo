const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript");
const minute = 60_000, day = 1440 * minute;
const base = Date.UTC(2026, 11, 19, 20);
let now = base, calls = [], respond = () => "sample";
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}
const kv = new Map();
const key = "ai_phone_diary_entry_timer_settings_v1";
const empty = () => [];
const mods = {
  react: require("react"), jsonrepair: require("jsonrepair"),
  "./kv-db": { kvGet: k => kv.get(k), kvSet: (k,v) => kv.set(k,v), registerKvMigration() {} },
  "./bg-timer": {},
  "./character-storage": { loadCharacters: () => ["A","B"].map(id => ({ id, name: id })) },
  "./settings-storage": {
    loadBindingConfig: empty, resolveBinding: () => ({ apiConfigId: "mock" }),
    loadApiConfigs: () => [{ id: "mock" }], loadPresets: empty,
    loadWorldBooks: empty, loadRegexes: empty, resolveUserIdentity: empty,
  },
  "./chat-engine": { ChatEngineError: Error, sendLLMRequest: async (...args) => {
    const id = args[4].characterName.slice(-1);
    calls.push(id);
    return respond(id);
  }},
  "./llm-prompt-assembler": { assemblePromptPayload: empty },
  "./short-term-assembler": { prepareShortTermContext: empty },
  "./memory-storage": { loadMemoryConfig: empty },
  "./memory-service": { retrieveMemoriesForPrompt: async () => [], retrieveCoreMemoriesForPrompt: async () => [] },
  "./memory-injector": { formatCoreMemories: empty, formatLongTermMemories: empty },
};
function load(name) {
  const code = ts.transpileModule(fs.readFileSync("lib/" + name + ".ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = mods["./" + name] = {};
  vm.runInNewContext(code, { exports, require: k => mods[k], Date: Clock,
    window: { dispatchEvent() {} }, CustomEvent: class {}, console: { warn() {} } });
  return exports;
}
load("diary-entry-types");
load("diary-entry-utils");
const tracker = load("diary-generating-tracker");
const storage = load("diary-entry-storage");
load("diary-entry-engine");
let run = load("diary-entry-timer-service").runDiaryEntryTimerCheck;
const manual = id => storage.createDiaryEntry({ characterId: id, characterName: id, body: "manual", blocks: [] });
const configure = ids => storage.saveDiaryEntryTimerSettings({
  ...storage.loadDiaryEntryTimerSettings(), enabled: true, characterIds: ids,
});
async function check(time, expected) {
  now = time;
  calls = [];
  await run();
  assert.equal(calls.join(""), expected, new Date(time).toISOString());
}
(async () => {
  configure(["A"]);
  await check(base, "A");
  const stale = storage.loadDiaryEntryTimerSettings();
  now += 19 * 60 * minute;
  const start = now;
  manual("A");
  storage.saveDiaryEntryTimerSettings(stale);
  await check(base + day, "");
  // Upgrade from an old failed attempt that occurred after the manual save.
  kv.set(key, JSON.stringify({ enabled: true, intervalHours: 24, characterIds: ["A"],
    lastRunAtByCharacter: { A: new Date(now).toISOString() } }));
  await check(start + day - 1, "");
  respond = () => { now += minute; return "sample"; };
  await check(start + day, "A");
  const due = now + day;
  await check(due - 1, "");
  respond = () => "  ";
  await check(due, "A");
  assert.equal(storage.loadDiaryEntries().length, 3);
  run = load("diary-entry-timer-service").runDiaryEntryTimerCheck;
  respond = () => { throw Error("offline"); };
  await check(due + 30 * minute - 1, "");
  await check(due + 30 * minute, "A");
  await check(due + 60 * minute, "A");
  const resume = due + 60 * minute + day;
  await check(resume - 1, "");
  configure([]);
  respond = id => id === "A" ? "" : "sample";
  await check(resume, "AB");
  now += minute;
  manual("A");
  await check(resume + 30 * minute, "");
  respond = () => "sample";
  await check(resume + day, "B");
  tracker.beginDiaryGeneration("A");
  await check(resume + day + minute, "");
  tracker.endDiaryGeneration("A");
  await check(now, "A");
  respond = () => { manual("A"); return "late"; };
  const count = storage.loadDiaryEntries().length;
  configure(["A"]);
  await check(now + day, "A");
  assert.equal(storage.loadDiaryEntries().length, count + 1);
  assert.equal(storage.loadDiaryEntries()[0].trigger, "manual");
  const change = options => storage.saveDiaryEntryTimerSettings({
    ...storage.loadDiaryEntryTimerSettings(), ...options,
  });
  change({ enabled: false, intervalHours: 2 });
  await check(now + day, "");
  respond = () => '{"body":"","blocks":[]}';
  change({ enabled: true });
  await check(now, "A");
  assert.equal(storage.loadDiaryEntries().length, count + 1);
  respond = () => '{"blocks":[{"type":"paragraph","text":"saved"}]}';
  await check(now + 30 * minute, "A");
  assert.equal(storage.loadDiaryEntries()[0].body, "saved");
  assert.equal(storage.loadDiaryEntryTimerSettings().retries.A, undefined);
  const next = now + 120 * minute;
  await check(next - 1, "");
  await check(next, "A");
  console.log("Diary timer checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
