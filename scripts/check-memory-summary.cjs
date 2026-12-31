// Synthetic only: run real pipeline/formatter with isolated clocks, API and storage.
const ts=require('typescript'),fs=require('fs'),assert=require('node:assert/strict'),Module=require('module');
const resolve=Module._resolveFilename;
Module._resolveFilename=function(s,...a){return resolve.call(this,s.startsWith('@/')?process.cwd()+'/'+s.slice(2):s,...a)};
require.extensions['.ts']=(m,p)=>m._compile(ts.transpileModule(fs.readFileSync(p,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,p);
require.extensions['.tsx']=require.extensions['.ts'];
global.CustomEvent=class extends Event {constructor(n,o){super(n);this.detail=o?.detail}};
global.fetch=()=>{throw Error('Network forbidden')};
const held=new Set();Object.defineProperty(global,'navigator',{value:{locks:{request:async(n,o,f)=>{if(held.has(n))return f(null);held.add(n);try{return await f({name:n})}finally{held.delete(n)}}}},configurable:true});
const mem=require('../lib/memory-storage.ts'),types=require('../lib/memory-types.ts'),timeline=require('../lib/short-term-assembler.ts'),api=require('../lib/api-helpers.ts'),settings=require('../lib/settings-storage.ts'),core=require('../lib/core-memory-builder.ts'),embedding=require('../lib/memory-embedding.ts');
global.window=new EventTarget();
const format=timeline.formatTimelineForSummarization, realNative=timeline.loadNativeTimeline, realCoreCheck=core.maybeRunCoreMemoryPipeline;
const states=new Map(),records=new Map();let entries=[],calls=[],deletes=[],counter=10,coreRuns=0,config,reply,failSave=false,apiBound=true;
const now=Date.UTC(2026,11,18,12),H=3600000,iso=t=>new Date(t).toISOString();let clock=now;const RealDate=Date;global.Date=class extends RealDate { constructor(...args){super(...(args.length?args:[clock]))} static now(){return clock} };
function seed(n=4,start=now-74*H){return Array.from({length:n},(_,i)=>({id:'e'+i,sourceApp:'chat',sourceDetail:'direct',timestamp:iso(start+i*60000),content:i===0?'用户：原定周五，后来改周六，需先询问。':'角色：书中人物的说法不代表我。'}))}
function reset(){states.clear();records.clear();entries=seed();calls=[];deletes=[];counter=10;coreRuns=0;failSave=false;apiBound=true;clock=now;config={...types.DEFAULT_MEMORY_CONFIG,summarizationMode:'time',summarizationEventInterval:10,vectorRecallEnabled:false};reply=async()=>({content:'合成总结'});}
mem.consumeEventCounter=(id,n)=>{counter=Math.max(0,counter-n)};
mem.loadMemoryConfig=()=>config;mem.getEventCounter=()=>counter;mem.resetEventCounter=()=>{counter=0};mem.getLastSummarizedTimestamp=()=>null;mem.setLastSummarizedTimestamp=()=>{};mem.getCoreMemoryCounter=()=>0;
mem.ensureSummaryCycleStart=async(id,start)=>states.set(id,{...(states.get(id)||{characterId:id}),cycleStartedAt:start});
mem.loadSummaryProgress=async id=>structuredClone(states.get(id)||{characterId:id});
mem.saveSummaryProgress=async(p,e)=>{if(failSave)throw Error('IDB unavailable');if(e){assert(!records.has(e.id));records.set(e.id,structuredClone(e))}states.set(p.characterId,structuredClone(p));};
mem.loadMemoryEntriesByType=async(id,t)=>[...records.values()].filter(e=>e.characterId===id&&e.type===t).sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
mem.deleteMemoryEntries=async ids=>{deletes.push(...ids);ids.forEach(id=>records.delete(id))};
timeline.loadNativeTimeline=()=>structuredClone(entries);
settings.resolveAuxiliaryApiConfig=()=>apiBound?{id:'mock',provider:'Custom',defaultModel:'mock'}:null;
api.simpleLLMCall=async(c,m)=>{calls.push(m[0].content);return reply()};
core.maybeRunCoreMemoryPipeline=async id=>{const p=states.get(id);if(config.autoBuildCoreEnabled&&p.coreCount>=config.coreSummarizationInterval){coreRuns++;states.set(id,{...p,coreCount:0})}};
embedding.resolveEmbeddingModel=()=>true;embedding.generateEmbedding=async()=>{throw Error('mock vector failure')};
const summarySource=require('../lib/memory-summary-source.ts'),realFreshTimeline=summarySource.loadFreshSummaryTimeline;
summarySource.loadFreshSummaryTimeline=async id=>timeline.loadNativeTimeline(id,{forSummarization:true});
const summary=require('../lib/memory-summarizer.ts');
const run=(o)=>summary.runSummarizationPipeline('a','角色',o),auto=()=>summary.maybeRunSummarization('a','角色');
const prior=(t=now-73*H)=>states.set('a',{characterId:'a',completedAt:iso(t),coveredAt:iso(t-1000),coveredIds:[]});
(async()=>{
reset();assert.equal(types.activeSummarizationPrompt(config),types.DEFAULT_TIME_SUMMARIZATION_PROMPT);config.summarizationPrompt='custom {{events}}';assert.equal(types.activeSummarizationPrompt(config),config.summarizationPrompt);config.timeSummarizationPrompt='time custom';assert.equal(types.activeSummarizationPrompt(config),'time custom');config.summarizationMode='events';assert.equal(types.activeSummarizationPrompt(config),'custom {{events}}');
for (const mode of ['time','events']) {
    reset();
    const key=mode==='time'?'timeSummarizationPrompt':'summarizationPrompt';
    Object.assign(config,{summarizationMode:mode,autoSummarizeEnabled:true,[key]:'遗漏材料 {{char}}'});
    await auto();
    for (const options of [{automatic:true},{},{force:true},{sinceTimestamp:iso(now-100*H)},{oldestFirst:true}]) {
        const result=await run(options);
        assert(!result.success && result.error.includes('{{events}}'));
    }
    const preview=await summary.previewOldestSummary('a','角色');
    assert(preview.error.includes('{{events}}') && preview.count===0 && preview.remaining===4);
    assert.deepEqual([calls.length,records.size,states.size,counter,coreRuns],[0,0,0,10,0]);
    config[key]='修正 {{EVENTS}}';
    const ready=await summary.previewOldestSummary('a','角色');
    assert.deepEqual(ready.ids,entries.map(e=>'chat:'+e.id));
    assert((await run({oldestFirst:true,expectedOldestIds:ready.ids})).success);
    assert.equal(calls.length,1);
    assert.equal((await summary.previewOldestSummary('a','角色')).total,0);
}
reset();prior(now-72*H);entries=seed(4,now-2*H);for(const [at,expected] of [[now-1,false],[now,true]]){clock=at;const d=summary.evaluateTimeSummary(states.get('a'),entries,clock);assert.equal(d.nextAt<=clock,expected)}
for(const [minutes,expected] of [[59,false],[60,true]]){entries=seed(4,now-minutes*60000-3*60000);assert.equal(summary.evaluateTimeSummary(states.get('a'),entries,now).nextAt<=now,expected)}
prior(now-96*H);entries=seed(4,now-60000);assert(summary.evaluateTimeSummary(states.get('a'),entries,now).nextAt<=now);assert(summary.evaluateTimeSummary(states.get('a'),entries,now,true).nextAt>now);
reset();entries=[];await auto();assert.equal(calls.length,0);entries=seed(3);await auto();assert.equal(calls.length,0);entries=seed(100,now-H);await auto();assert.equal(calls.length,0);
reset();entries=seed(4,now-120*H);await auto();assert.equal(calls.length,0);assert.match((await summary.inspectTimeSummary('a')).reason,/首次/);
reset();config.autoSummarizeEnabled=false;await auto();assert.equal(calls.length,0);assert((await run()).success);assert.equal(records.size,1);assert.equal(counter,0);assert.equal(states.get('a').completedAt,iso(now));await auto();assert.equal(calls.length,1);
// Same timestamp and new data during generation are retained for the next batch.
reset();entries=seed(4,now-H).map(e=>({...e,timestamp:iso(now-H)}));reply=async()=>{entries.push({...entries[0],id:'late'});return {content:'合成总结'}};assert((await run()).success);assert.deepEqual(summary.pendingSummaryEntries('a',states.get('a')).map(e=>e.id),['late']);await run();assert.equal(calls.length,1);
// Manual selection skips no earlier pending records and never moves an existing cursor backward.
reset();entries=[...seed(4,now-100*H),...seed(4,now-H).map(e=>({...e,id:e.id+'new'}))];assert((await run({sinceTimestamp:iso(now-2*H)})).success);assert.equal(states.get('a').coveredAt,undefined);assert.equal(summary.pendingSummaryEntries('a',states.get('a')).length,4);assert((await run()).success);assert.equal(summary.pendingSummaryEntries('a',states.get('a')).length,0);
// Concurrent manual/auto and a second tab lock cannot issue two requests.
reset();prior();entries=seed(4,now-H*2);let release;reply=()=>new Promise(r=>release=r);const pending=run();for(let i=0;i<100&&!release;i++)await new Promise(setImmediate);assert.equal((await run()).success,false);await auto();assert.equal(calls.length,1);release({content:'ok'});assert((await pending).success);held.add('float-memory-summary:a');assert.equal((await run()).success,false);held.clear();
// Failures keep the batch and prevent repeated automatic wakeups from spending.
for(const output of [{content:' '},{content:'partial',wasTruncated:true},{content:null,error:'network'}]){
reset();prior();entries=seed(4,now-H*2);reply=async()=>output;const before=states.get('a').coveredAt;assert.equal((await run()).success,false);assert.equal(states.get('a').coveredAt,before);assert.equal(records.size,0);for(let i=0;i<3;i++)await auto();assert.equal(calls.length,1);}
reset();prior();entries=seed(4,now-H*2);apiBound=false;await auto();assert.equal(calls.length,0);assert.equal(states.get('a').completedAt,iso(now-73*H));
reset();failSave=true;assert.equal((await run()).success,false);assert.equal(calls.length,0);assert.equal(records.size,0);
reset();entries=seed().map(e=>({...e,content:'长'.repeat(15000)}));assert.equal((await run()).success,false);assert.equal(calls.length,0);assert.equal(records.size,0);
reset();config.vectorRecallEnabled=true;assert((await run()).success);assert.equal(records.size,1);
// MEM-02: old core + 500 long terms => no delete; 501 => only oldest long term, other character safe.
reset();for(let i=0;i<499;i++)records.set('old'+i,{id:'old'+i,characterId:'a',type:'long_term',createdAt:iso(now-200*H+i)});records.set('core',{id:'core',characterId:'a',type:'core',createdAt:iso(now-300*H)});records.set('other',{id:'other',characterId:'b',type:'long_term',createdAt:iso(now-400*H)});assert((await run()).success);assert.equal(deletes.length,0);entries=seed(4,now+H).map(e=>({...e,id:e.id+'next'}));clock+=2*H;assert((await run()).success);assert.deepEqual(deletes,['old0']);assert(records.has('core')&&records.has('other'));
reset();for(let i=0;i<5;i++){entries=seed(4,now+i*H).map(e=>({...e,id:e.id+'-'+i}));clock=now+i*H+600000;assert((await run()).success)}assert.equal(coreRuns,1);assert.equal(records.size,5);
// Real formatter and source rules: metadata-only title, same book, direct switch, leave, missing title.
reset();const reading=(id,title)=>({id,sourceApp:'chat',sourceDetail:'direct',timestamp:iso(now),content:'讨论正文',readingDiscussion:true,readingBookTitle:title});const text=format([reading('1','甲'),reading('2','甲'),reading('3','乙'),{...reading('4','乙'),readingDiscussion:false},reading('5','乙'),reading('6',undefined)],{timeAware:true}).eventsText;assert.equal((text.match(/共读作品：甲/g)||[]).length,1);assert.equal((text.match(/共读作品：乙/g)||[]).length,2);assert(!text.includes('undefined'));assert.equal(timeline.filterTimelineByAllowedSources([{...reading('7','甲'),groupSessionId:'group',sourceDetail:'chat_offline'}],{group_chat:false}).length,0);
reset();config.shortTermAllowedSources={chat:false};await run();assert.equal(calls.length,0);



// Exercise the real core gate and builder: fifth saved long term triggers one core request.
reset();const mockCoreCheck=core.maybeRunCoreMemoryPipeline;core.maybeRunCoreMemoryPipeline=realCoreCheck;
mem.loadSummaryCoreCount=async id=>states.get(id)?.coreCount||0;mem.resetSummaryCoreCount=async id=>states.set(id,{...states.get(id),coreCount:0});mem.getLastCoreSummarizedTimestamp=()=>null;mem.setLastCoreSummarizedTimestamp=()=>{};mem.saveMemoryEntry=async e=>records.set(e.id,e);
for(let i=0;i<5;i++){entries=seed(4,now+i*H).map(e=>({...e,id:e.id+'real-'+i}));clock=now+i*H+600000;assert((await run()).success);assert.equal([...records.values()].filter(e=>e.type==='core').length,i===4?1:0)}
assert.equal(calls.length,6);assert.equal(states.get('a').coreCount,0);core.maybeRunCoreMemoryPipeline=mockCoreCheck;
// Actual activity guard, event-mode compatibility and post-commit interruption.
reset();delete config.summarizationMode;counter=9;await auto();assert.equal(calls.length,0);counter=10;await auto();assert.equal(records.size,1);
reset();const activity=require('../lib/memory-summary-activity.ts');const endActivity=activity.beginMemoryChatActivity('a');assert.equal((await run()).success,false);assert.equal(calls.length,0);endActivity();await Promise.resolve();assert((await run()).success);
reset();const saveAtomic=mem.saveSummaryProgress;mem.saveSummaryProgress=async(p,e)=>{await saveAtomic(p,e);if(e)throw Error('simulated interruption after commit')};assert.equal((await run()).success,false);mem.saveSummaryProgress=saveAtomic;assert.equal(records.size,1);await run();assert.equal(calls.length,1);assert.equal(states.get('a').coreCount,1);
reset();const coreHook=core.maybeRunCoreMemoryPipeline;core.maybeRunCoreMemoryPipeline=async()=>({success:false,error:'core failure'});assert((await run()).success);await run();assert.equal(records.size,1);assert.equal(calls.length,1);assert.match(states.get('a').status,/核心提炼失败/);core.maybeRunCoreMemoryPipeline=coreHook;
// A recently initialized first cycle survives a long suspension past 96 hours.
reset();entries=seed(4,now-48*H);await summary.inspectTimeSummary('a');clock=now+60*H;await auto();assert.equal(records.size,1);
// Load the actual timeline through upstream storage fixtures; inspect the actual request text.
reset();const chat=require('../lib/chat-storage.ts'),chars=require('../lib/character-storage.ts'),kv=require('../lib/kv-db.ts');
chat.loadChatSessions=()=>[{id:'s',contactId:'a'},{id:'g',isGroup:true,participantIds:['a'],groupName:'group'}];chars.loadCharacters=()=>[{id:'a',name:'角色'}];settings.resolveUserIdentity=()=>({name:'用户'});
chat.loadChatMessages=sid=>sid==='g'?[{id:'group-private-leak',sessionId:sid,role:'user',content:'GROUP SECRET',createdAt:iso(now-1000)}]:[
{id:'book-1',role:'user',origin:'reading_discuss',content:'书中人物说要离开，不是我说的。',mediaData:{readingBookTitle:'灯塔'},createdAt:iso(now-20000)},
{id:'book-2',role:'assistant',origin:'reading_discuss',content:'我认为这个人物仍在犹豫。',mediaData:{readingBookTitle:'灯塔'},createdAt:iso(now-19000)},
{id:'book-3',role:'user',origin:'reading_discuss',content:'接着读另一部。',mediaData:{readingBookTitle:'长日将尽'},createdAt:iso(now-18000)},
{id:'change',role:'user',content:'原定周五改周六，先询问。',createdAt:iso(now-17000)},
{id:'hidden',role:'assistant',nativeToolCalls:[{id:'t',name:'tool',args:{private:'SECRET TOOL'}}],content:'SECRET TOOL',createdAt:iso(now-16000)},
{id:'tool',role:'tool',content:'SECRET PARAM',createdAt:iso(now-15000)},
{id:'retracted',role:'user',isRetracted:true,content:'RETRACTED',createdAt:iso(now-14000)},
{id:'error',role:'system',content:'FAILED REQUEST',createdAt:iso(now-13000)}].map(e=>({sessionId:'s',...e}));
kv.kvGet=k=>k==='ai_phone_chat_offline_turns:s'?JSON.stringify([{id:'off',sessionId:'s',userContent:'RAW XML',assistantContent:'RAW XML',summary:'线下已有摘要',summaryTag:'summary',createdAt:iso(now-12000)},{id:'empty',sessionId:'s',userContent:'RAW XML EMPTY',assistantContent:'RAW XML EMPTY',summary:'',createdAt:iso(now-11000)}]):null;
config.shortTermAllowedSources={chat:true,group_chat:false};timeline.loadNativeTimeline=realNative;
assert((await run()).success);assert.equal(calls.length,1);assert(calls[0].includes('[共读作品：灯塔]')&&calls[0].includes('[共读作品：长日将尽]'));assert.equal(calls[0].split('[共读作品：灯塔]').length-1,1);assert(calls[0].includes('原定周五改周六')&&calls[0].includes('线下已有摘要'));for(const secret of ['GROUP SECRET','SECRET TOOL','SECRET PARAM','RETRACTED','FAILED REQUEST','RAW XML'])assert(!calls[0].includes(secret),secret);

// The fresh summary path reads committed records without overwriting any live chat/KV cache.
const db=require('../lib/chat-db.ts').chatDb;chat.hydrateChatStorage=async()=>{};
const persistedSessions=[{id:'persisted-s',contactId:'a'}];const persistedMessages=seed(4,now-H).map(e=>({id:e.id+'persisted',sessionId:'persisted-s',role:'user',content:'persisted-only '+e.id,createdAt:e.timestamp}));
db.sessions.toArray=async()=>persistedSessions;db.messages.where=key=>({anyOf:ids=>({toArray:async()=>persistedMessages.filter(m=>ids.includes(m.sessionId))})});
chat.loadChatMessages=()=>[];chat.loadChatSessions=()=>[];kv.kvReadPersisted=async key=>JSON.stringify([{id:'fresh-offline',sessionId:'persisted-s',userContent:'raw not included',assistantContent:'raw not included',summary:'persisted-only offline',createdAt:iso(now-1000)}]);
const freshTimeline=await realFreshTimeline('a');assert(freshTimeline.some(e=>e.content.includes('persisted-only e0')));assert(freshTimeline.some(e=>e.content.includes('persisted only offline')));assert.equal(chat.loadChatMessages('persisted-s').length,0);assert.equal(chat.loadChatSessions().length,0);
console.log('PASS MEM-02 capacity; MEM-03 clocks, modes, prompts, manual continuity, snapshot IDs, concurrency, failure suppression, core count, books and sources');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{global.Date=RealDate});
