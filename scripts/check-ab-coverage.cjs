const ts = require('typescript'), fs = require('fs'), assert = require('node:assert/strict'), Module = require('module');
const original = Module._resolveFilename;
Module._resolveFilename = function(spec, ...args) { return original.call(this, spec.startsWith('@/') ? process.cwd() + '/' + spec.slice(2) : spec, ...args) };
require.extensions['.ts'] = (m, p) => m._compile(ts.transpileModule(fs.readFileSync(p, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, p);
const { assemblePromptPayload } = require('../lib/llm-prompt-assembler.ts');
const { buildProviderRequest, toLlmRequestMessages } = require('../lib/llm-provider-adapter.ts');
const { beginWindow, resumeHistory } = require('../lib/history-window.ts');
global.fetch = () => { throw Error("No network in history tests") };
global.localStorage = { getItem(k) { return this[k] ?? null }, setItem(k, v) { this[k] = v }, removeItem(k) { delete this[k] } };

const {buildOfflinePromptHistory}=require("../lib/offline-prompt-builder.ts")
const {prepareShortTermContext}=require("../lib/short-term-assembler.ts")
const ledger=require("../lib/cache-diagnostics.ts")
const {exportOpusDiagnostics}=require("../lib/cache-diagnostic-export.ts")
const start=Date.UTC(2026,0,1), iso=ms=>new Date(start+ms).toISOString()
let now=start, seq=0, events=[], budget=9000
global.Date=class extends Date {
    constructor(...args){super(...(args.length?args:[now]))}
    static now(){return now}
}
const session={id:"private-session",contactId:"c",offlineSummaryRetry:false}
const actor={id:"c",name:"Actor"}
const chat=require("../lib/chat-storage.ts")
chat.loadChatSessions=()=>[session]
chat.loadChatMessages=()=>events
require("../lib/character-storage.ts").loadCharacters=()=>[actor]
require("../lib/memory-storage.ts").loadMemoryConfig=()=>({shortTermOfflineTokenBudget:budget,shortTermTokenBudget:budget})
const timeline=Array.from({length:80},(_,i)=>({
    id:"private-"+i,sessionId:session.id,role:i%2?"assistant":"user",
    content:"event-"+i+" "+"读".repeat(106),createdAt:iso((i+1)*1000)
}))
const turns=Array.from({length:6},(_,i)=>({
    id:"turn-"+i,createdAt:iso(i*120000),userContent:"question-"+i,
    assistantContent:"answer-"+i,summary:"summary-"+i
}))
const tools=[{name:"ob_search",description:"private-tool",parameters:{type:"object",properties:{}}}]
const read=d=>JSON.parse(localStorage.getItem(d.key))
function run(scope,n,o={}){
    now=start+n*120000-30000+(o.offset||0)
    events=o.events??timeline
    const job={retry:o.retry},round="private-round-"+(++seq),id="private-request-"+seq
    budget=o.budget??9000
    const offline=o.mode!=="线上"
    const d=beginWindow(job,[scope,o.actor??"c",offline],o.version??1,o.mode??"线下",budget,o.growth??6000,!o.disabled,true,round)
    if(o.trial) d.ordinaryOffline=true
    const history=buildOfflinePromptHistory(session,o.turns??turns.slice(0,n),"question-"+n)
    o.history?.(history)
    const prepare=draft=>prepareShortTermContext("c","chat",{draft,history,userName:"Reader",offlineMode:offline,
        privateMomentBatches:o.batches,includeDirectChatEntries:offline,excludeOfflineSessionId:session.id,includeNativeToolHistory:true,timeAware:true,
        alternative:x=>draft.alternative=render(x)})
    const preset={opusOnlineEnd:"a",opusOfflineEnd:"a",prompts:["a","shortTermMemory","memoryLongTerm"].map(identifier=>({
        identifier,name:identifier,enabled:true,role:"system",marker:identifier!=="a",content:identifier==="a"?(o.fixed??"fixed"):""
    }))}
    const render=x=>toLlmRequestMessages(assemblePromptPayload({...x,preset,history:x.truncatedHistory,character:actor,
        worldBooks:[],regexes:[],appId:"chat",appTags:offline?["chat","offline"]:["chat"],nativeToolHistory:true,timeAware:true,
        longTermMemories:o.memory??"private-memory-"+n}))
    let messages=render(prepare(d))
    if(d.alternative) d.original=structuredClone(messages)
    const config={provider:"OpenRouter",defaultModel:"anthropic/claude-opus-5.5",opusRound:round,
        opusRoute:true,apiKey:"private-key",enableNativeTools:true,historyDraft:()=>d,...o.config}
    require("../lib/history-window.ts").rememberRendering(d,d.alternative??messages)
    if(o.ob) require("../lib/chat-engine.ts").prependOfflineObNotice(messages,config)
    o.plugin?.(messages,d)
    const req=buildProviderRequest(config,preset,messages,{tools:o.tools??tools,stream:o.stream})
    o.afterBuild?.(req)
    const encoded=JSON.stringify(req.body)
    const count=(encoded.match(/"cache_control":/g)||[]).length
    const c=d.diagnostic?.coverage
    const ticket={round,id,time:now,status:req.opusStatus,policy:req.opusCachePolicy,
        source:{mode:"offline",kind:"initial"},session:session.id}
    const bill=(write,t=ticket,outcome="complete")=>ledger.recordOpus(t,outcome,write==null?undefined:{
        prompt_tokens:60000,completion_tokens:200,prompt_tokens_details:{cached_tokens:40075,cache_write_tokens:write}})
    if(o.capture){
        ledger.captureCacheRequest(req,session.id,id,ticket.source,{bodyText:encoded})
        ledger.startOpusCapture(ticket)
        ledger.finishCacheRequest(id,"complete",200)
    }
    const save=()=>job.saved?.(o.savedId??"turn-"+n)
    if(o.save!==false) save()
    if(o.write!=null) bill(o.write)
    return {req,d,c,count,save,ticket,bill,config,preset,messages}
}

const {estimateTokens}=require("../lib/token-counter.ts")
const capture={capture:true,write:0}
const exported=(groups=ledger.getOpusLedger(),scope="visible")=>exportOpusDiagnostics(groups,scope)
const latest=()=>exported().rounds[0].requests[0].history.coverage
const base99=Array.from({length:99},(_,i)=>({...timeline[i%80],id:"msg"+i,content:"evt"+i+" "+"文".repeat(95),createdAt:iso((i<34?i-36:i-33)*1000)}))
if(require.main!==module) module.exports={run,base99,turns,timeline,iso,read,ledger,exported,latest,capture,tools,buildProviderRequest,resumeHistory}
else {
const sizes=[8746,9462,10029,10514]
for(let n=1;n<=4;n++){
    const probe=run("base",n,{save:false})
    turns[n-1].assistantContent+="x".repeat(4*(sizes[n-1]-probe.d.size))
    const r=run("base",n,capture)
    const wire=r.req.body.messages
    assert.equal(r.count,2)
    assert.equal(!!r.d.alternative,n>1)
    assert.equal(r.d.size,sizes[n-1])
    assert.equal(JSON.stringify(wire).match(/event-\d+ /g).length,80)
    assert.equal(JSON.stringify(wire).match(/private-memory-/g).length,1)
    assert.ok(wire.at(-1).content.includes("private-memory-"+n))
    const c=latest()
    assert.deepEqual([c.a,c.aBlock,c.b,c.eventStart,c.eventEnd,c.after],[1,1,3,4,4,80])
    assert.equal(c.eventEstimatedTokens,estimateTokens(wire[3].content))
    assert.equal(c.eventUtf16,wire[3].content.length)
    assert.equal(c.candidate,n===1?undefined:6)
    assert.equal(c.equalThroughEvent,n>1?true:undefined)
    assert.equal(c.equalThroughCandidate,n>2?true:undefined)
    assert.ok(!JSON.stringify(exported()).includes("private-"))
    if(n>1) assert.ok(!JSON.stringify(exported()).includes(r.c.candidateKey))
}
const single=exported(ledger.getOpusLedger().slice(0,1),"round")
assert.ok(!JSON.stringify(single).includes("equalThrough"))
const changed=structuredClone(turns.slice(0,5))
changed[1].assistantContent=changed[1].assistantContent.replace("answer","edited")
run("base",5,{...capture,turns:changed})
assert.equal(latest().equalThroughEvent,true)
assert.equal(latest().equalThroughCandidate,false)
changed[1].id="different-turn"
run("base",5,{...capture,turns:changed})
assert.equal(latest().equalThroughCandidate,undefined)
const edited=structuredClone(timeline)
edited[5].content=edited[5].content.replace("读","换")
run("base",6,{...capture,events:edited})
assert.equal(latest().equalThroughEvent,false)
assert.equal(latest().equalThroughCandidate,undefined)
function pair(key,options={}){
    run(key,1,options)
    return run(key,2,options)
}
pair("split",capture)
const split=[...timeline,{...timeline[0],id:"split",createdAt:iso(150000)}]
run("split",3,{...capture,events:split})
assert.equal(latest().after,81)
assert.equal(latest().skip,"boundary")
assert.equal(latest().eventEstimatedTokens,undefined)
assert.equal(latest().equalThroughEvent,undefined)
const mixed=timeline.map((e,i)=>i===5?{...e,origin:"reading_discuss"}:e)
pair("mixed",{...capture,events:mixed})
assert.equal(latest().skip,"mixed")
assert.equal(latest().equalThroughEvent,undefined)
assert.equal(latest().eventEstimatedTokens,undefined)
for(const alt of [false,true]) for(const short of [true,false]){
    const events=alt?timeline:timeline.slice(0,55)
    const r=pair("plugin"+alt+short,{...capture,events,plugin:(list,d)=>{
        const event=(d.alternative??list).find(m=>m.marker?.includes("ShortTerm Event"))
        event.content=short?"short":event.content.replace("读","改")
    }})
    assert.equal(!!r.d.alternative,alt)
    assert.equal(r.count,2)
    const c=latest()
    assert.deepEqual([c.after,c.ambiguous,c.eventEstimatedTokens,c.equalThroughEvent],[0,events.length,undefined,undefined])
}
pair("retry",capture)
run("retry",3,{...capture,retry:true})
assert.equal(latest().skip,"retry")
assert.equal(latest().equalThroughCandidate,undefined)
pair("released",capture)
const prior=ledger.getCacheDiagnostics().snapshots.find(s=>s.opusRound===ledger.getOpusLedger()[1].entries[0].round)
prior.body=undefined
prior.bodyReleased=true
assert.equal(latest().equalThroughEvent,undefined)
pair("clear",capture)
ledger.clearOpusLedger()
run("clear",3,capture)
assert.equal(latest().equalThroughEvent,undefined)
run("clear",4,capture)
assert.equal(latest().equalThroughCandidate,true)
ledger.setCacheDiagnostics(false)
assert.ok(!JSON.stringify(exported()).includes("equalThrough"))
console.log("PASS A+B wire, event and reply comparisons, redaction, scope, retries, edits and missing evidence")

// Previous usage may arrive after assembly. Apply this round's action in send order.
for(const oldWrite of [0,1500]) for(const write of [0,1500,undefined]) for(const afterSave of [false,true]){
    const key="race"+oldWrite+write+afterSave
    const old=pair(key)
    const r=run(key,3,{save:false})
    old.bill(oldWrite)
    old.bill(1500,{...old.ticket})
    r.bill(1500,{...r.ticket,continuation:true,id:"tool"})
    if(afterSave) r.save()
    r.bill(write)
    if(!afterSave) r.save()
    const expected=write===0?0:Number(oldWrite>0)+Number(write>0)
    assert.equal(read(r.d).writes,expected,key)
    if(expected===2){
        assert.equal(run(key,4,{offset:3600000}).d.diagnostic.reason,"rewrite_pause")
        resumeHistory()
        assert.equal(run(key,4).d.diagnostic.state,"built")
    }
}
const delayed=pair("delayed")
const newer=run("delayed",3,{write:1500})
delayed.bill(0)
assert.equal(read(newer.d).writes,1)
const stale=run("delayed",4,{save:false,write:1500})
const winner=run("delayed",4,{write:0})
stale.save()
assert.equal(read(stale.d).round,winner.d.round)
assert.equal(read(stale.d).writes,0)
const old=pair("pause",{write:1500})
const pending=run("pause",3)
const racing=run("pause",4,{save:false,offset:3600000})
pending.bill(1500)
racing.save()
assert.equal(read(old.d).writes,2)
resumeHistory()
const warm=pair("expiry",{write:1500})
assert.equal(read(warm.d).writes,1)
const cold=run("expiry",3,{offset:58*60000,write:1500})
assert.equal(read(cold.d).writes,0)
assert.equal(cold.d.diagnostic.cycleId,warm.d.diagnostic.cycleId)
assert.equal(cold.d.size,10029)
console.log("PASS late usage, save order, duplicate, tool, stale job, pause, resume and one-hour reset")

}
