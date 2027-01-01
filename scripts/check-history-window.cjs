const ts = require('typescript'), fs = require('fs'), assert = require('node:assert/strict'), Module = require('module');
const original = Module._resolveFilename;
Module._resolveFilename = function(spec, ...args) { return original.call(this, spec.startsWith('@/') ? process.cwd() + '/' + spec.slice(2) : spec, ...args) };
require.extensions['.ts'] = (m, p) => m._compile(ts.transpileModule(fs.readFileSync(p, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, p);
const { assemblePromptPayload } = require('../lib/llm-prompt-assembler.ts');
const { buildProviderRequest, toLlmRequestMessages } = require('../lib/llm-provider-adapter.ts');
const { beginWindow, chooseStart, observeWrite, resumeHistory, pausedWindows } = require('../lib/history-window.ts');
global.fetch = () => { throw Error("No network in history tests") };
global.localStorage = { getItem(k) { return this[k] ?? null }, setItem(k, v) { this[k] = v }, removeItem(k) { delete this[k] } };
const preset = {
opusOnlineEnd: "a", opusOfflineEnd: "a", prompts: [
        { identifier: "a", name: "a", enabled: true, role: "system", content: "fixed" },
        { identifier: "shortTermMemory", marker: true, enabled: true, name: "shortTermMemory", role: "system", content: "" }
    ]
};
let seq = 0;
const history = n => Array.from({ length: n }, (_, i) => ({ id: 'h' + i, role: i % 2 ? 'assistant' : 'user', content: "item" + i, createdAt: "2026-12-14T11:00:00.000Z" }));
function prepare(h, offline = false, events = false, fields = {}) {
    const items = h.map((_, historyIndex) => ({ kind: "history", historyIndex, timestamp: h[historyIndex].createdAt }));
    if (events) items.splice(2, 0, { kind: "event", text: "event", sourceTag: "recent_chat", timestamp: h[0].createdAt });
    const llm = assemblePromptPayload({
preset, history: h, character: { name: "Actor", id: "c" }, regexes: [], worldBooks: [], ...fields,
        appTags: offline ? ["chat", "offline"] : ["chat"], timeAware: true, unifiedRecentItems: items, nativeToolHistory: true
});
    return toLlmRequestMessages(llm);
}
function make(scope, h, opts = {}) {
    const job = {}, round = "r" + ++seq;
    const d = beginWindow(job, [scope, !!opts.offline], 1, "测试", 5, 4, !opts.observe, true, round);
    const cfg = {
provider: "OpenRouter", defaultModel: "anthropic/claude-opus-5.5", apiKey: "test", opusRoute: true, opusRound: round,
        enableNativeTools: true, historyDraft: () => d
};
    const pool = h.map((m, msgIdx) => ({ tokens: 1, kind: "history", msgIdx }));
    const base = Math.max(0, h.length - 5), start = chooseStart(d, pool, h, base);
    const raw = prepare(h.slice(base), opts.offline, opts.events, opts.fields);
    if (start !== base) { d.alternative = prepare(h.slice(start), opts.offline, opts.events, opts.fields); d.original = structuredClone(raw) }
    const send = (messages = raw, config = cfg) => buildProviderRequest(config, preset, messages, { stream: true, tools: opts.tools });
    const plain = () => send(raw, { ...cfg, historyDraft: undefined });
    return { d, cfg, send, plain, raw, save: () => job.saved?.(), start };
}
const marks = req => req.body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.cache_control).map(p => p.text) : []);
function checkCalendarIsolation() {
    const { buildNativeChatTools } = require('../lib/chat-engine.ts');
    const calendar = { source: 'internal', sourceId: 'calendar_management', name: '日历管理', description: '日历' };
    const bundle = ids => buildNativeChatTools([calendar], ids, { pinCalendar: true });
    const tools = bundle([]).definitions;
    assert.equal(tools.length, 4);
    assert.deepEqual(tools, bundle(['internal:calendar_management']).definitions);
    assert.equal(bundle([]).loaderMap.size, 0);
    assert.equal(buildNativeChatTools([], [], { pinCalendar: true }).definitions.length, 0);
    assert.equal(buildNativeChatTools([calendar], [], { actorNames: ['角色'] }).loaderMap.size, 1);
    const [anchor, historyBlock] = preset.prompts;
    const marker = { ...historyBlock, identifier: 'calendarSchedule', name: '日程' };
    const macro = { ...anchor, identifier: 'activity', content: '{{当前日程}} {{currentSchedule}}' };
    const originalPrompts = preset.prompts;
    for (const offline of [false, true]) for (const separateRuntimeContext of [false, true]) {
        for (const [index, prompts] of [
            [marker, macro, anchor, historyBlock], [anchor, marker, macro, historyBlock], [anchor, historyBlock, marker, macro],
        ].entries()) {
            preset.prompts = prompts;
            const scope = 'calendar-' + [offline, separateRuntimeContext, index].join('-');
            const send = (n, current, upcoming) => {
                const x = make(scope, history(n), { offline, tools: offline ? undefined : tools,
                    fields: { separateRuntimeContext, privateSchedule: { current, background: "PAST_" + n, upcoming } } });
                const req = x.send();
                assert.equal(marks(req).length, 2, req.opusStatus);
                assert.ok(!x.d.failed);
                const messages = req.body.messages;
                const tail = messages.at(-1).content;
                assert.ok(tail.includes("PAST_" + n));
                assert.ok(tail.includes(upcoming) && tail.includes(current));
                assert.equal(tail.split(current).length, 2);
                const end = messages.findLastIndex(m => Array.isArray(m.content) && m.content.some(p => p.cache_control));
                const prefix = JSON.stringify([req.body.tools, req.body.reasoning, messages.slice(0, end + 1)]);
                assert.ok(!prefix.includes("PAST_" + n));
                assert.ok(!prefix.includes(current) && !prefix.includes(upcoming));
                x.save();
                return prefix;
            };
            const first = send(5, 'ACTIVITY_1', 'PLAN_1');
            assert.equal(send(6, 'ACTIVITY_2', 'PLAN_2'), first);
            assert.equal(send(7, 'NO_ACTIVE', 'NO_PLANS'), first);
        }
    }
    preset.prompts = originalPrompts;
    console.log('PASS calendar changes preserve complete A/B prefixes, stable calendar tools, online/offline and both runtime modes');
}
checkCalendarIsolation();
// Only consecutive warm main requests count toward the rewrite guard.
function checkRewriteExpiry() {
    const { recordOpus } = require('../lib/cache-diagnostics.ts');
    const realNow = Date.now;
    let now = Date.UTC(2026, 11, 18);
    Date.now = () => now;
    const advance = minutes => { now += minutes * 60000 };
    const stored = x => JSON.parse(localStorage.getItem(x.d.key));
    try {
        for (const offline of [false, true]) for (const beforeSave of [false, true]) {
            for (const gap of [59, 60, 61]) for (const write of [0, 1500]) {
                const scope = ["expiry", offline, beforeSave, gap, write].join("-");
                const next = () => make(scope, history(5), { offline });
                const step = (minutes, amount, count) => {
                    advance(minutes);
                    const x = next(), req = x.send();
                    assert.equal(marks(req).length, 2, scope);
                    const report = () => observeWrite(x.cfg.opusRound, amount, 3000);
                    if (beforeSave) report();
                    x.save();
                    if (!beforeSave) report();
                    const state = stored(x);
                    assert.equal(state.at, now);
                    assert.equal(state.writes, count, scope + " writes after " + minutes + " min");
                    assert.deepEqual([...pausedWindows()], count === 2 ? [[x.d.key, "rewrite"]] : []);
                    return { state, req };
                };
                const first = step(0, 1500, 0);
                step(1, 1500, 1);
                const paused = gap === 59 && write === 1500;
                const current = step(gap, write, paused ? 2 : 0);
                assert.deepEqual(marks(current.req), marks(first.req));
                assert.equal(current.req.opusCachePolicy.history.state, "reused");
                for (const key of ["start", "end", "digest", "cycleId", "cycleStartedAt"])
                    assert.deepEqual(current.state[key], first.state[key]);
                if (!paused) {
                    step(1, 1500, 1);
                    step(1, 1500, 2);
                }
                advance(60);
                const blocked = next().send();
                assert.equal(blocked.opusCachePolicy.history.reason, "rewrite_pause");
                assert.deepEqual(marks(blocked), marks(first.req).slice(0, 1));
                resumeHistory();
                assert.equal(step(1, 1500, 0).req.opusCachePolicy.history.state, "built");
            }
        }

        const start = (offline = false, n = 5) => make("expiry-isolation", history(n), { offline });
        const commit = x => { x.send(); x.save(); observeWrite(x.cfg.opusRound, 1500, 3000) };
        commit(start());
        commit(start(true));
        advance(1);
        const warm = start();
        commit(warm);
        const original = stored(warm);
        assert.equal(original.writes, 1);
        assert.equal(stored(start(true)).writes, 0);
        const late = start();
        late.send(); // delayed usage, never saved
        advance(60);
        const cancelled = start();
        cancelled.send();
        observeWrite(cancelled.cfg.opusRound, 1500, 3000);
        assert.deepEqual(stored(warm), original);
        const fresh = start();
        commit(fresh);
        const reset = stored(fresh);
        assert.equal(reset.writes, 0);
        observeWrite(late.cfg.opusRound, 1500, 3000);
        assert.deepEqual(stored(fresh), reset);

        advance(1);
        const x = start(), main = x.send();
        const proposal = structuredClone(x.d.proposed);
        const follow = x.send([...x.raw,
            {role:"assistant",content:"",toolCalls:[{id:"p",name:"plan",args:{}}]},
            {role:"tool",toolCallId:"p",name:"plan",content:"done"}]);
        assert.equal(follow.opusContinuation, true);
        const usage = req => recordOpus({round:req.opusRound, continuation:req.opusContinuation,
            id:req.opusRound + "-" + req.opusContinuation, time:now, status:req.opusStatus},
            "complete", {prompt_tokens_details:{cached_tokens:3000, cache_write_tokens:1500}});
        usage(follow);
        assert.deepEqual(x.d.proposed, proposal);
        x.save();
        usage(main);
        assert.deepEqual(stored(x), {...proposal, writes:1});
        const rebuilt = start(false, 11);
        commit(rebuilt);
        assert.equal(rebuilt.d.diagnostic.reason, "limit");
        assert.equal(stored(rebuilt).writes, 0);
        assert.equal(pausedWindows().size, 0);
    } finally {
        Date.now = realNow;
    }
}
checkRewriteExpiry();

{
    const sample = make("remaining", history(5));
    sample.d.budget = 6500;
    sample.d.growth = 1500;
    sample.d.size = 7534;
    const request = sample.send();
    const summary = request.opusCachePolicy.history.windowSummary;
    assert.equal(summary, "H 6500 / 上限 8000 / 当前估算 7534 / 周期余量 466 token");
    assert.ok(request.opusStatus.includes(summary));
    assert.doesNotMatch(make("observe-only", history(5), {observe:true}).send().opusStatus, /周期余量/);
}
function round(scope, n, o = {}) {
    const m = make(scope, history(n), o), r = m.send();
    assert.equal(marks(r).length, 2, r.opusStatus);
    assert.equal(r.body.messages.some(m => m.marker), false);
    assert.deepEqual(m.send().body, r.body);
    m.save(); m.save();
    return [m.start, marks(r)[1].slice(-5)];
}
for (const [n, start] of [[5, 0], [7, 0], [9, 0], [11, 6], [13, 6], [15, 6], [17, 12]]) {
    const result = round("cycle", n);
    assert.equal(result[0], start);
    assert.equal(result[1], ("item" + (start + 3)).slice(-5));
    if (n === 5) round("cycle", 5, { offline: true });
}
let m = make("cycle", history(19));
assert.deepEqual(m.send(m.raw.map(({ opusEnd, ...x }) => x)).body.messages.length, m.raw.length);
assert.equal(marks(m.send()).length, 1);
for (const scope of ["edit", "delete", "plugin", "event", "tools"]) {
    round(scope, 5);
    let h = history(7);
    if (scope === "edit") h[0].content = "changed";
    if (scope === "delete") h[0].id = "other";
    const m = make(scope, h, { events: scope === "event" });
    if (scope === "plugin") m.raw[0].content = "plugin";
    if (scope === "tools") m.cfg.opusEffort = "low";
    assert.deepEqual(m.send().body, m.plain().body, scope);
}
const observe = make("obs", history(7), { observe: true });
assert.deepEqual(observe.send().body, observe.plain().body);
let prev = make("parallel", history(5)), next = make("parallel", history(7));
prev.send(); next.send(); next.save(); prev.save();
assert.equal(make("parallel", history(9)).start, 2);
const lost = make("cancel", history(5)); lost.send();
assert.equal(make("cancel", history(7)).start, 2);
round("rewrite", 5);
for (const n of [7, 9]) {
    const x = make("rewrite", history(n)); x.send(); x.save(); observeWrite(x.cfg.opusRound, 1500, 3000);
}
assert.match(make("rewrite", history(11)).send().opusStatus, /暂停/);
assert.deepEqual([...pausedWindows().values()], ["rewrite"]);
resumeHistory(); assert.equal(pausedWindows().size, 0); round("rewrite", 11);
const bubbles = history(7);
bubbles[2].role = "assistant";
assert.equal(make("bubble", bubbles).start, 0);
const tool = make("tool", history(5));
const twice = tool.send([...tool.raw, { role: "assistant", content: "", toolCalls: [{ id: "x", name: "hold", args: {}, thoughtSignature: "google" }], openRouterReasoningDetails: [{ type: "reasoning.text", signature: "test" }] }, { role: "tool", name: "hold", toolCallId: "x", content: "ok" }]);
assert.deepEqual(marks(twice), marks(tool.send()));
assert.equal(twice.body.messages.at(-2).reasoning_details[0].signature, "test");
assert.equal(twice.body.messages.at(-2).tool_calls[0].extra_content.google.thought_signature, "google");
assert.equal(twice.body.messages.at(-1).tool_call_id, "x");
assert.equal(JSON.stringify(localStorage).includes("item"), false);
console.log("PASS windows, real assembler, A/B, boundary, switch, retry, edit, cancel, pause, tools");
for (const [turns, expired] of [[1, false], [6, false], [6, true]]) {
    const baseline = turns * 13000 * 4;
    let b = 0;
    for (let i = 0; i < turns; i++)b += 13000 * (!i || expired ? 8 : .2) + 600 * i * 4;
    console.log({ turns, expired, baseline: baseline / 1e6, window: b / 1e6 });
    assert.equal(b < baseline, turns === 6 && !expired);
}
const mem = require('../lib/memory-storage.ts');
const { prepareShortTermContext } = require('../lib/short-term-assembler.ts');
mem.loadMemoryConfig = () => ({ shortTermTokenBudget: 30, shortTermOfflineTokenBudget: 42 });
for (const offline of [false, true]) {
    const limit = offline ? 42 : 30;
    for (const n of [5, 7, 9]) {
        const job = {};
        const h = history(n);
        const d = beginWindow(job, ["real", offline], 1, "test", limit, 24, true, true, "test" + ++seq);
        let alt;
        const base = prepareShortTermContext("c", "chat", { history: h, draft: d, offlineMode: offline, alternative: v => alt = v });
        assert.equal(base.truncatedHistory.length, Math.min(limit / 6, n));
        assert.equal((alt ?? base).truncatedHistory.length, n);
        const render = x => toLlmRequestMessages(assemblePromptPayload({
...x, preset, history: x.truncatedHistory,
            character: { name: "Actor", id: "c" }, regexes: [], worldBooks: [], appTags: offline ? ["chat", "offline"] : ["chat"]
}));
        const msgs = render(base);
        if (alt) { d.alternative = render(alt); d.original = structuredClone(msgs) }
        const r = buildProviderRequest({
provider: "OpenRouter", defaultModel: "anthropic/claude-opus-5.5", apiKey: "test",
            opusRoute: true, opusRound: d.round, historyDraft: () => d
}, preset, msgs, {});
        assert.equal(marks(r).length, 2, r.opusStatus);
        assert.ok(marks(r)[1].endsWith("item3"));
        job.saved();
    }
}
console.log("PASS timeline budgets + assembler + final body");
// Boundary cases from the on-device samples. All IDs and texts are synthetic.
const base = make("clock", history(5), {offline:true});
const anchored = marks(base.send());
base.save();
const tomorrow = history(7);
tomorrow[4].createdAt="2026-12-15T11:01:00.000Z";
const shifted=make("clock", tomorrow, {offline:true});
assert.deepEqual(marks(shifted.send()),anchored);
const exact = make("clock", history(7), {offline:true});
const cfg5={...exact.cfg,opusTTL:"5m"};
assert.deepEqual(exact.send(exact.raw,cfg5).body,exact.send(exact.raw,{...cfg5,historyDraft:undefined}).body);
for (const role of ["tool","assistant"]){
 const rows=history(5);
 if(role==="tool")Object.assign(rows[1],{role,nativeToolResult:{toolCallId:'missing',name:"hold",content:"fake"}});
 else rows[1].nativeToolCalls=[{id:"not-finished",name:"hold",args:{}}];
 assert.equal(marks(make("orphan-"+role,rows).send()).length,1);
}
const replay=history(5);
Object.assign(replay[1],{content:"",nativeToolCalls:[{id:"h",name:"hold",args:{},thoughtSignature:"fake"}],
 nativeToolOpenRouterReasoningDetails:[{type:"reasoning.text",signature:"synthetic"}]});
Object.assign(replay[2],{role:"tool",nativeToolResult:{name:"hold",toolCallId:"h",content:"returned"}});
const toolRound=make("replay",replay);
const re=toolRound.send();
assert.equal(marks(re).length,2);
assert.equal(re.body.messages.find(m=>m.role==="tool").content,"returned");
assert.equal(re.body.messages.find(m=>m.tool_calls).reasoning_details[0].signature,"synthetic");
const events=make("stable-event",history(5),{events:true});
const initial=events.send();
events.save();
const following=make("stable-event",history(7),{events:true});
assert.deepEqual(marks(initial),marks(following.send()));
const otherModel={...following.cfg,defaultModel:"anthropic/claude-sonnet-4.5"};
assert.deepEqual(following.send(following.raw,otherModel).body,following.send(following.raw,{...otherModel,historyDraft:undefined}).body);
console.log("PASS cross-day, 5m, orphan tools, metadata, events and isolation");

// Leading events share the A system message, then slide out of the normal budget.
function mergedEvents(scope, turn, change = "") {
    const h = history(5 + turn * 2);
    const job = {}, round = "events" + ++seq;
    const d = beginWindow(job, [scope], 1, "offline", 9, 8, true, true, round);
    const events = Array.from({ length: 4 }, (_, i) => ({
        kind: "entry", entryId: "event" + i, sourceTag: "recent_chat", tokens: 1
    }));
    const pool = [...events, ...h.map((_, msgIdx) => ({ kind: "history", msgIdx, tokens: 1 }))];
    const base = pool.length - 9;
    const start = chooseStart(d, pool, h, base);
    const render = index => {
        const rows = h.slice(Math.max(0, index - events.length));
        const items = [
            ...events.slice(index).map(e => ({ kind: "event", text: e.entryId, sourceTag: e.sourceTag, timestamp: h[0].createdAt })),
            ...rows.map((m, historyIndex) => ({ kind: "history", historyIndex, timestamp: m.createdAt }))
        ];
        return toLlmRequestMessages(assemblePromptPayload({
            preset, history: rows, character: { name: "Actor", id: "c" }, regexes: [], worldBooks: [],
            appTags: ["chat", "offline"], timeAware: true, unifiedRecentItems: items, nativeToolHistory: true
        }));
    };
    const raw = render(base);
    if (start !== base && d.end) {
        d.original = structuredClone(raw);
        d.alternative = render(start);
        if (change === "plugin") raw[0].content += " plugin";
        if (change === "edit") d.alternative[0].content += " edited";
    }
    const cfg = { provider: "OpenRouter", defaultModel: "anthropic/claude-opus-5.5",
        apiKey: "test", opusRoute: true, opusRound: round };
    const plain = buildProviderRequest(cfg, preset, raw, {});
    const result = buildProviderRequest({ ...cfg, historyDraft: () => d }, preset, raw, {});
    assert.deepEqual(result.body.messages[0].content[0], plain.body.messages[0].content[0]);
    if (change || d.blocked) assert.deepEqual(result.body, plain.body);
    job.saved();
    return result;
}
const firstEvent = mergedEvents("five", 0);
assert.match(firstEvent.body.messages[0].content[1].text, /event0/);
for (let turn = 1; turn <= 4; turn++) {
    const r = mergedEvents("five", turn);
    assert.match(r.opusStatus, /沿用当前缓存周期/);
    assert.deepEqual(r.body.messages.slice(0, 5), firstEvent.body.messages.slice(0, 5));
    assert.ok(JSON.stringify(r.body.messages).includes("item" + (4 + turn * 2)));
}
assert.match(mergedEvents("five", 5).opusStatus, /开始新缓存周期/);
mergedEvents("guard", 0);
assert.match(mergedEvents("guard", 1, "plugin").opusStatus, /插件修改/);
assert.match(mergedEvents("guard", 2).opusStatus, /沿用当前缓存周期/);
assert.match(mergedEvents("guard", 3, "edit").opusStatus, /起始块变化/);
assert.match(mergedEvents("guard", 4, "plugin").opusStatus, /插件修改/);
assert.match(mergedEvents("guard", 5).opusStatus, /已暂停/);
assert.deepEqual([...pausedWindows().values()], ["validation"]);
resumeHistory();
assert.equal(pausedWindows().size, 0);
assert.match(mergedEvents("guard", 5).opusStatus, /首次建立历史缓存/);
console.log("PASS merged A + sliding events, five turns, rollover, plugin, retry, pause and restore");

// The follow-up uses a different tools array, while the main window advances and rolls over.
for (const n of [5,7,9,11,13]) {
    const m = make("plan-continuation", history(n), {offline:true});
    const primary = buildProviderRequest(m.cfg, preset, m.raw, { stream:true, tools:[{ name: 'plan', description: 'plan', parameters: {type: 'object'} }] });
    assert.equal(marks(primary).length, 2, primary.opusStatus);
    if (n === 11) assert.match(primary.opusStatus, /开始新缓存周期/);
    if (n === 13) assert.match(primary.opusStatus, /沿用当前缓存周期/);
    const follow = m.send([...m.raw,
        {role:"assistant",content:"",toolCalls:[{id:"p",name:"plan",args:{}}]},
        {role:"tool",toolCallId:"p",name:"plan",content:"done"}]);
    assert.equal(follow.opusContinuation, true);
    assert.match(follow.opusStatus, /工具后续.*工具或推理参数变化/);
    assert.equal(marks(follow).length, 1);
    assert.ok(!m.d.failed);
    m.save();
}
console.log("PASS isolated tool fallback across consecutive rounds and rollover");

// Run both proactive triggers through the real request adapter, without network.
const kv = require('../lib/kv-db.ts');
const prefs = new Map();
kv.kvGet = key => prefs.get(key);
kv.kvSet = (key, value) => prefs.set(key,value);
const { proactiveApi, saveProactivePolicy } = require('../lib/proactive-api.ts');
const mainApi = Object.freeze({id:'main',apiKey:'secret-main',provider:'OpenRouter',defaultModel:'anthropic/claude-opus-5.5',opusRoute:true,opusTTL:'1h'});
const spare = {...mainApi,id:'spare',apiKey:'secret-spare',defaultModel:'test/flash'};
const apis = [mainApi,spare];
const resolve = tag => proactiveApi(mainApi,apis,['chat','text',tag]);
const request = tag => buildProviderRequest({...resolve(tag),opusRound:'sample'},preset,prepare(history(5)),{});
assert.equal(marks(request('followup')).length,1);
assert.equal(marks(request('idle_wake')).length,0);
assert.deepEqual(request('idle_wake').body.provider, request('followup').body.provider);
for(const tag of ['followup','idle_wake']){
    saveProactivePolicy(tag,{mode:'independent',apiId:'spare'});
    assert.equal(request(tag).body.model,'test/flash');
    assert.equal(marks(request(tag)).length,0);
    assert.equal(proactiveApi(mainApi,[mainApi],[tag]), undefined);
    saveProactivePolicy(tag,{mode:'off'});
    assert.equal(marks(request(tag)).length,0);
    saveProactivePolicy(tag,{mode:'inherit'});
    assert.equal(marks(request(tag)).length,1);
}
saveProactivePolicy('idle_wake',{mode:'independent',apiId:'spare'});
for(const tag of ['followup','offline','moments','timed_wake','period_care','user_timed_wake']) assert.equal(resolve(tag),mainApi);
assert.ok(!JSON.stringify([...prefs]).includes('secret'));
console.log("PASS proactive defaults, routing, missing config, no A/B, independent settings, no secret copies");

const relay = {...mainApi,id:"relay",provider:"OpenAI",baseUrl:"https://example.invalid/v1"};
const mixed = [...apis,relay];
for (const mode of ["inherit","off","independent"]) {
    saveProactivePolicy("followup",{mode,apiId:"spare"});
    for (const bound of [mainApi,relay,spare]) {
        const selected = proactiveApi(bound,mixed,["chat","followup"]);
        assert.equal(selected.id,mode==="independent"?"spare":bound.id);
        const req=buildProviderRequest({...selected,opusRound:"sample"},preset,prepare(history(5)),{});
        assert.equal(marks(req).length,mode==="inherit" && bound===mainApi ? 1:0);
    }
}
const charScope = id => beginWindow({},["identity",id,"session",false,"api","model"],1,"test",5,4,true,true,"test-"+id);
assert.notEqual(charScope("alice").key,charScope("bob").key);
console.log("PASS mixed character API bindings, relay with identical model name, isolated history keys");

// MEM-03 baseline: a long-term memory injected before A changes the validated B prefix.
for (const offline of [false,true]) {
    const scope = "memory-inside-A-" + offline;
    const before = make(scope, history(5), {offline}); before.send(); before.save();
    for (let n=0;n<3;n++) {
        const x=make(scope,history(5),{offline});
        x.send(x.raw.map((m,i)=>i===0?{...m,content:m.content+"\nupdated-long-term-memory"}:m));
        x.save();
        if(n<2) assert.equal(x.d.failed,true);
        else { assert.equal(x.d.diagnostic.reason,"validation_pause"); assert.equal(x.d.diagnostic.state,"paused"); }
    }
}
console.log("PASS memory-inside-A reproduces known validation_pause in online/offline; pause preserved");

// Argon uses the same history budget, without the Opus API contract or ledger.
{
    const { beginArgonWindow, isVertexArgon } = require('../lib/argon-window.ts');
    const { buildOfflinePromptHistory } = require('../lib/offline-prompt-builder.ts');
    const cfg = { provider:'Custom', baseUrl:'https://example.invalid/api/vertex/v1',
        defaultModel:'google/gemini-4-argon', apiKey:'mock', enableNativeTools:true };
    assert.ok(isVertexArgon(cfg));
    assert.ok(!isVertexArgon({...cfg,provider:'OpenRouter'}));
    assert.ok(!isVertexArgon({...cfg,baseUrl:'https://example.invalid/v1'}));
    assert.ok(!isVertexArgon({...cfg,defaultModel:'google/gemini-4-carbon'}));
    const run = (scope, rows, offline=false, growth=4) => {
        const job={};
        const {draft,history:source}=beginArgonWindow(job,[scope],1,offline,5,growth,rows);
        const pool=source.map((_,msgIdx)=>({kind:'history',msgIdx,tokens:1}));
        const start=chooseStart(draft,pool,source,Math.max(0,rows.length-5));
        const messages=prepare(source.slice(start),offline,false,{separateRuntimeContext:true});
        const request=buildProviderRequest(cfg,preset,messages);
        assert.equal(request.opusRound,undefined);
        assert.ok(!JSON.stringify(request.body).includes('cache_control'));
        return {start, source, draft, job, wire:request.body.messages};
    };
    for(const offline of [false,true]){
        const budget=offline?42:30;
        const initialCount=budget/6;
        for(const extra of [0,2,4]){
            const job={}, rows=history(initialCount+extra);
            const {draft,history:source}=beginArgonWindow(job,['argon-timeline'],1,offline,budget,12,rows);
            const options={history:source,offlineMode:offline,includeNativeToolHistory:true};
            const baseline=prepareShortTermContext('c','chat',options);
            const selected=prepareShortTermContext('c','chat',{...options,draft});
            assert.equal(baseline.truncatedHistory.length,initialCount);
            assert.deepEqual(selected.truncatedHistory.map(m=>m.id),rows.slice(extra===4?4:0).map(m=>m.id));
            assert.equal(!!draft.keep,extra===2);
            job.saved();
        }
        const first=run('group',history(5),offline);
        assert.equal(first.start,0);
        assert.equal(first.draft.keep,undefined);
        first.job.saved();
        const next=run('group',history(7),offline);
        assert.equal(next.start,0);
        assert.ok(next.draft.keep);
        assert.deepEqual(next.wire.slice(0,first.wire.length-1),first.wire.slice(0,-1));
        next.job.saved();
        assert.equal(run('group',history(9),offline).start,0);
        const over=run('group',history(11),offline);
        assert.equal(over.start,6);
        // Unsaved requests must not move the previously committed start.
        assert.equal(run('group',history(7),offline).start,0);
        const edit=history(7);edit[2].content='corrected';
        assert.ok(JSON.stringify(run('group',edit,offline).wire).includes('corrected'));
        const removed=run('group',history(9).slice(2),offline);
        assert.equal(removed.start,2);
        assert.ok(!JSON.stringify(removed.wire).includes('item0'));
        assert.equal(run('group',history(7),offline,0).start,2);
    }
    const inputs=prepare(history(5),false,false,{separateRuntimeContext:true});
    const options={tools:[{name:'hold',description:'hold',parameters:{type:'object',properties:{}}}]};
    const original=buildProviderRequest(cfg,preset,inputs,options).body;
    const continued=buildProviderRequest(cfg,preset,[...inputs,
        {role:'assistant',content:'',toolCalls:[{id:'t',name:'hold',args:{}}]},
        {role:'tool',toolCallId:'t',name:'hold',content:'ok'}],options).body;
    assert.deepEqual(continued.messages.slice(0,-2),original.messages);
    assert.deepEqual(continued.tools,original.tools);
    assert.equal(continued.messages.at(-1).tool_call_id,'t');
    assert.equal(continued.messages.at(-2).tool_calls[0].id,'t');
    assert.ok(!JSON.stringify(continued).includes('cache_control'));
    const orphan=history(5);
    orphan[1].nativeToolCalls=[{id:'t',name:'hold',args:{}}];
    assert.equal(run('orphan',orphan).draft.proposed,undefined);
    const session={id:'offline'};
    const pending=buildOfflinePromptHistory(session,[],'question');
    pending[0].createdAt='2026-12-07T08:29:00.000Z';
    run('timestamp',pending,true).job.saved('turn');
    const saved=buildOfflinePromptHistory(session,[{id:'turn',createdAt:'2026-12-07T08:30:30.000Z',
        userContent:'question',assistantContent:'answer',summary:'summary'}],'another');
    const next=run('timestamp',saved,true);
    assert.ok(next.draft.keep);
    assert.equal(next.source[0].createdAt,pending[0].createdAt);
    assert.notEqual(saved[0].createdAt,pending[0].createdAt);
    assert.ok(!localStorage.getItem(next.draft.key).includes('question'));
    assert.equal(run('another',saved,true).source[0].createdAt,saved[0].createdAt);
    console.log('PASS Argon growth, cap, failure, edits, isolation, offline time and plain compatible payload');
}
