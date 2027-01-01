const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const assert = require('node:assert/strict');
const ts = require(process.env.TYPESCRIPT_PATH || 'typescript');
const root = path.resolve(__dirname, '..');
const loaded = new Map();
function compile(file) {
    if (loaded.has(file)) return loaded.get(file).exports;
    const mod = new Module(path.join(root, file));
    mod.filename = path.join(root, file);
    loaded.set(file, mod);
    mod.require = id => {
        const real = { './macro-engine': 'lib/macro-engine.ts', './character-time': 'lib/character-time.ts', './chat-runtime-context': 'lib/chat-runtime-context.ts' };
        if (real[id]) return compile(real[id]);
        if (id === './prompt-time') return { resolvePromptTimeAware: value => value !== false, getPromptTimestampOptionsForTimeContext: () => ({}), formatPromptTimestamp: () => '' };
        if (id === './prompt-sanitizer') return { stripStateAndInnerForPrompt: value => value };
        return new Proxy({}, { get: () => () => '' });
    };
    mod._compile(ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, mod.filename);
    return mod.exports;
}
const { assemblePromptPayload } = compile('lib/llm-prompt-assembler.ts');
const { MacroEngine } = compile('lib/macro-engine.ts');
const { createChatRuntimeContext } = compile('lib/chat-runtime-context.ts');
const prompt = (identifier, content) => ({ identifier, name: identifier, role: 'system', content, enabled: true, injection_position: 0, injection_depth: 0 });
const base = {
    character: { id: 'c', name: '角色' }, history: [{ id: 'u', role: 'user', content: '你好', createdAt: '2026-12-03T00:00:00Z' }], worldBooks: [], regexes: [], timeAware: false,
    preset: { prompts: [prompt('main', '固定规则'), { ...prompt('shortTermMemory', ''), marker: true }, prompt('tail', '{{timeContext}} 当前日程：{{当前日程}} {{statusRegionSection}}') ] },
    statusRegionSection: '每轮输出状态及内心。基于当前状态 {{state}} 更新。',
    initialStateValues: [{ name: '好感度', value: 80 }],
    timeContext: { timeContext: '现在10:00', systemTimeZone: 'UTC', characterTime: '10:00' }, currentSchedule: '阅读',
};
const old = assemblePromptPayload(base);
const privateSchedule = { current: '日程甲', background: '下午 修理旧相机', upcoming: '日程乙' };
const marker = { ...prompt('calendarSchedule', ''), marker: true };
const render = (prompts, options = {}) => assemblePromptPayload({
    ...base, privateSchedule, scheduleSummary: '完整周历', preset: { prompts }, ...options,
});
const currentOnly = render(base.preset.prompts);
assert.match(currentOnly.at(-1).content, /日程甲/);
assert.doesNotMatch(JSON.stringify(currentOnly), /旧相机|日程乙|完整周历/);
assert.ok(currentOnly.some(m => m.role === 'system' && m.content.includes('现在10:00')));
const markerOnly = render([marker]);
assert.match(markerOnly.at(-1).content, /日程甲[\s\S]*日程乙/);
assert.match(markerOnly.at(-1).content, /不主动报时[\s\S]*下午 修理旧相机/);
assert.doesNotMatch(JSON.stringify(markerOnly), /完整周历/);
assert.doesNotMatch(JSON.stringify(render([{ ...marker, enabled: false }])), /日程甲|旧相机|日程乙|完整周历|chat_runtime_context/);
assert.doesNotMatch(JSON.stringify(render([marker, ...base.preset.prompts],
    { separateRuntimeContext: true, runtimeTimeEnabled: false })), /日程甲|旧相机|日程乙|完整周历|现在10:00/);
assert.match(JSON.stringify(render([marker], { appId: 'calendar' })), /完整周历/);
assert.match(JSON.stringify(render([marker], { appId: 'moments' })), /完整周历/);
assert.ok(old.some(m => m.role === 'system' && m.content.includes('现在10:00')));
const first = assemblePromptPayload({ ...base, separateRuntimeContext: true });
const next = assemblePromptPayload({ ...base, separateRuntimeContext: true, initialStateValues: [{ name: '好感度', value: 81 }], timeContext: { ...base.timeContext, timeContext: '现在10:01' }, currentSchedule: '散步' });
assert.deepEqual(first.filter(m => m.role === 'system'), next.filter(m => m.role === 'system'));
assert.equal(first.at(-1).role, 'user');
assert.match(first.at(-1).content, /好感度:80/);
assert.match(next.at(-1).content, /好感度:81/);
assert.match(next.at(-1).content, /现在10:01/);
assert.match(next.at(-1).content, /散步/);
const timeOff = assemblePromptPayload({ ...base, separateRuntimeContext: true, runtimeTimeEnabled: false });
assert.ok(!JSON.stringify(timeOff).includes('现在10:00'));
assert.match(timeOff.at(-1).content, /好感度:80/);
const statusOff = assemblePromptPayload({ ...base, separateRuntimeContext: true, statusRegionSection: '' });
assert.ok(!JSON.stringify(statusOff).includes('好感度:80'));
const engine = new MacroEngine('角色', '用户');
engine.statusRegionSection = '[状态栏]自定义输出契约[/状态栏]'; engine.stateStr = '[好感度:88]';
const runtime = createChatRuntimeContext(true, true); runtime.attach(engine);
assert.equal(engine.expand('{{statusRegionSection}}'), engine.statusRegionSection);
assert.match(runtime.message().content, /好感度:88/);
assert.equal(engine.expand('{{char}} {{user}}'), '角色 用户');
const none = createChatRuntimeContext(true, true);assert.equal(none.message(), undefined);
const offlineBase = { ...base, preset: { prompts: [prompt('main', '固定规则'), prompt('offline', '<chat_offline_format>{{timeContext}} 日程：{{当前日程}} 输出 <content> 与 <summary>。{{statusRegionSection}}</chat_offline_format>')] } };
const offlineFirst = assemblePromptPayload({ ...offlineBase, separateRuntimeContext: true });
const offlineNext = assemblePromptPayload({ ...offlineBase, separateRuntimeContext: true, timeContext: { ...base.timeContext, timeContext: '现在10:02' }, currentSchedule: '散步' });
assert.deepEqual(offlineFirst.filter(m => m.role === 'system'), offlineNext.filter(m => m.role === 'system'));
assert.match(offlineNext.at(-1).content, /现在10:02/);
assert.match(offlineNext.at(-1).content, /散步/);
assert.ok(offlineNext.some(m => m.role === 'system' && m.content.includes('输出 <content> 与 <summary>')));
const offlineOff = assemblePromptPayload({ ...offlineBase, separateRuntimeContext: true, runtimeTimeEnabled: false });
assert.ok(!JSON.stringify(offlineOff).includes('现在10:00'));
assert.ok(assemblePromptPayload(offlineBase).some(m => m.role === 'system' && m.content.includes('现在10:00')));
console.log('PASS: assembler preserves fixed system rules; runtime user tail carries latest state/time; independent time/status controls; disabled compatibility; nested and custom contracts.');

