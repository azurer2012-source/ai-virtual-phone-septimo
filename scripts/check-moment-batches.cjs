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

const storage=require("../lib/moments-storage.ts")
const {loadNativeTimeline}=require("../lib/short-term-assembler.ts")
const minute=60000
const post={id:"post",authorType:"character",authorId:"c",content:"咖啡店门口那棵树今天开花了，想等到明年再来看看。",photoDescription:"照片长提示词",visibility:[],likes:[],createdAt:iso(0)}
let posts=[post],comments=[]
storage.loadMomentPosts=()=>posts
storage.loadMomentComments=id=>comments.filter(c=>c.postId===id)
const comment=(id,t,type="user",extra={})=>({id,postId:post.id,authorType:type,
    authorId:type==="character"?"c":type,authorName:type==="npc"?"小林":undefined,
    content:"fact-"+id,createdAt:iso(t*minute),...extra})
function send(scope,t,offline,split,turnTimes=[3],save=true){
    now=start+t*minute
    const job={},round="r"+(++seq)
    const d=beginWindow(job,[scope,offline],1,offline?"线下":"线上",budget,6000,true,true,round)
    const turns=turnTimes.map((m,i)=>({id:"turn-"+i,createdAt:iso(m*minute),
        userContent:"question-"+i,assistantContent:"answer-"+i,summary:"summary-"+i}))
    const history=buildOfflinePromptHistory(session,turns,"current")
    if(!offline) for(const [i,m] of history.entries()){m.id="msg-"+i;m.content=m.content.replace(/<[^>]+>/g,"")}
    const preset={opusOnlineEnd:"a",opusOfflineEnd:"a",prompts:["a","shortTermMemory"].map(identifier=>({
        identifier,name:identifier,enabled:true,role:"system",marker:identifier!=="a",content:identifier==="a"?"fixed":""
    }))}
    const render=x=>toLlmRequestMessages(assemblePromptPayload({...x,preset,history:x.truncatedHistory,character:actor,
        worldBooks:[],regexes:[],appId:"chat",appTags:offline?["chat","offline"]:["chat"],nativeToolHistory:true,timeAware:true}))
    const base=prepareShortTermContext("c","chat",{draft:d,history,userName:"Reader",offlineMode:offline,
        privateMomentBatches:split,includeDirectChatEntries:offline,excludeOfflineSessionId:session.id,
        includeNativeToolHistory:true,timeAware:true,alternative:x=>d.alternative=render(x)})
    const messages=render(base)
    if(d.alternative)d.original=structuredClone(messages)
    const config={provider:"OpenRouter",defaultModel:"anthropic/claude-opus-5.5",opusRound:round,
        opusRoute:true,apiKey:"mock",enableNativeTools:true,historyDraft:()=>d}
    const req=buildProviderRequest(config,preset,messages,{})
    const wire=req.body.messages
    const marks=wire.flatMap((m,i)=>Array.isArray(m.content)&&m.content.some(p=>p.cache_control)?[i]:[])
    if(save)job.saved?.("saved-"+t)
    const {messages:_,...params}=req.body
    return {d,base,wire,marks,body:req.body,config,preset,messages,job,prefix:JSON.stringify([params,wire.slice(0,marks[1]+1)]),
        text:JSON.stringify(wire),state:d.diagnostic.reason??d.diagnostic.state}
}
function scenario(split,offline){
    comments=[]
    const key="main-"+split
    const log=[send(key,5,offline,split)]
    for(const [i,time] of [20,35,44].entries()){
        comments.push(comment("wave"+i,time,["user","npc","character"][i],
            {privateBatch:{id:"batch"+i,at:start+(time+1)*minute}}))
        log.push(send(key,time+2,offline,split,[3,6,23,38].slice(0,i+2)))
    }
    console.log({split,offline},log.map(r=>[r.state,r.d.size,r.d.size == null ? undefined : r.d.budget+r.d.growth-r.d.size,r.marks]))
    assert.deepEqual(log.map(r=>r.state),split?["first","reused","reused","reused"]:["first","validation","validation","validation_pause"])
    if(split) for(const [i,r] of log.entries()){
        assert.equal(r.prefix,log[0].prefix)
        assert.equal(r.marks.length,2)
        assert.equal(r.text.split(post.content).length,2)
        assert.equal(r.text.split(post.photoDescription).length,2)
        assert.equal(r.text.match(/fact-wave/g)?.length??0,i)
    }
}
for(const offline of [true,false]) scenario(false,offline)

for(const offline of [true,false]) scenario(true,offline)

const batch=(key,t)=>({id:key,at:start+t*minute})
const momentRows=(opts={})=>loadNativeTimeline("c",{appId:"chat",privateMomentBatches:true,userName:"Reader",timeAware:true,...opts})
    .filter(e=>e.sourceApp==="moments")
const phase=(id,t,type="npc",extra={})=>comment(id,t,type,{privateBatch:batch(id,t),...extra})
comments=[]
const none=send("plain",5,false,true)
assert.deepEqual(none.body,send("control",5,false,false).body)
assert.equal(momentRows().length,1)
comments=[comment("legacy",1)]
assert.deepEqual(send("upgrade",5,true,true).body,send("legacy",5,true,false).body)
comments.push(phase("fresh",8))
const upgraded=send("upgrade",9,true,true,[3,6])
assert.equal(upgraded.state,"reused")
assert.ok(upgraded.prefix.includes("fact-legacy")&&!upgraded.prefix.includes("fact-fresh"))
const oldKey=upgraded.d.key
const stored=localStorage.getItem(oldKey)
const preview=send("upgrade",10,true,true,[3,6],false)
assert.equal(localStorage.getItem(oldKey),stored)
const follow=buildProviderRequest(preview.config,preview.preset,[...preview.messages,
    {role:"assistant",content:"",toolCalls:[{id:"ob",name:"search",args:{}}]},
    {role:"tool",toolCallId:"ob",name:"search",content:"done"}],{})
assert.ok(follow.opusContinuation)
assert.deepEqual(follow.body.messages.slice(0,preview.marks[1]+1),preview.wire.slice(0,preview.marks[1]+1))
assert.equal(localStorage.getItem(oldKey),stored)
comments[0].content="edited visible fact"
assert.equal(send("upgrade",11,true,true,[3,6]).state,"validation")
assert.equal(send("upgrade",12,true,true,[3,6]).state,"validation")
assert.equal(send("upgrade",13,true,true,[3,6]).state,"validation_pause")
resumeHistory()

// A post behind B and a reply arriving while the initial request is outstanding.
comments=[]
const after=send("behind",5,false,true,[-3])
comments.push(phase("onlyNPC",6))
const after2=send("behind",8,false,true,[-3,7])
assert.equal(after.prefix,after2.prefix)
assert.equal(after2.text.split("fact-onlyNPC").length,2)
comments=[]
const waiting=send("late",5,true,true,[3],false)
comments.push(phase("backdated",2),phase("sameTime",3))
waiting.job.saved("saved-late")
for(const t of [6,7,8]){
    const r=send("late",t,true,true,[3,5])
    assert.equal(r.prefix,waiting.prefix)
    assert.equal(r.text.match(/fact-/g).length,2)
}
comments=[]
const before=send("before",5,true,true)
comments.push(phase("one",6))
for(const t of [7,8,9]) assert.equal(send("before",t,true,true,[3,5]).prefix,before.prefix)
comments.push(phase("two",10),phase("three",11))
const waves=send("waves",12,true,true,[3])
assert.equal(waves.wire.filter(m=>JSON.stringify(m).includes("fact-")).length,1)
assert.equal(waves.text.match(/fact-/g).length,3)
assert.equal(new Set(momentRows().map(x=>x.id)).size,4)
const inPrefix=send("known",14,true,true,[13])
assert.equal(send("known",15,true,true,[13,14]).prefix,inPrefix.prefix)
comments[1].content="changed-two"
assert.equal(send("known",16,true,true,[13,14]).state,"validation")
comments=[]
console.log("PASS legacy, original B, cancel, tool continuation, late arrival, same-time, pause and edits")

// Independent deadlines, no polling. Both the prompt and world-book context
// consume only released facts while summaries and other apps see live rows.
now=start+minute
const timed=comment("wait",1,"user",{privateBatch:storage.pendingMomentBatch("wait")})
comments=[timed]
const like={authorType:"user",authorId:"user",createdAt:iso(minute)}
storage.markNewMomentLike(post,like)
post.likes=[like]
now+=4*minute
const secondLike={authorType:"npc",authorId:"n2",authorName:"赞者",createdAt:iso(5*minute)}
storage.markNewMomentLike(post,secondLike)
post.likes.push(secondLike)
comments.push(comment("newer",5,"npc",{privateBatch:storage.pendingMomentBatch("other")}))
const live=momentRows({privateMomentBatches:undefined})
assert.deepEqual(momentRows({forSummarization:true}),live)
assert.deepEqual(momentRows({appId:"moments"}),live)
assert.ok(live[0].content.includes("fact-newer"))
for(const seconds of [299,300,301]){
    now=start+minute+seconds*1000
    const rows=momentRows()
    assert.equal(rows.length,seconds<300?1:3)
    const wb=prepareShortTermContext("c","chat",{privateMomentBatches:true,history:[]}).wbActivationContext
    assert.equal(wb.includes("fact-wait"),seconds>=300)
    assert.equal(wb.includes("赞者"),seconds>=300)
    assert.ok(!wb.includes("fact-newer"))
}
const visible=momentRows()
// An explicit decision after expiry clears only pending, not the visible event.
delete comments.find(c=>c.id==="wait").privateBatch.pending
assert.deepEqual(momentRows(),visible)
post.likes=[]
assert.ok(!JSON.stringify(momentRows()).includes("赞者"))
const again={...like,createdAt:new Date().toISOString()}
storage.markNewMomentLike(post,again)
assert.notEqual(again.privateBatch.id,like.privateBatch.id)
post.likes=[again]
comments.push(phase("reply",7,"character",{replyToCommentId:"wait",replyToAuthorId:"user",replyToAuthorType:"user"}))
now=start+8*minute
assert.deepEqual(momentRows().find(x=>x.content.includes("fact-wait")),visible.find(x=>x.content.includes("fact-wait")))
const reply=momentRows().at(-1).content
assert.ok(reply.includes("Actor→Reader")&&reply.includes("原评")&&!reply.includes(post.content)&&!reply.includes(post.photoDescription))
assert.ok(!reply.includes("fact-wait"))
assert.ok(!momentRows({timeAware:false}).at(-1).content.includes("2026-"))
const imported=structuredClone([post,comments])
const expected=momentRows()
posts=[imported[0]];comments=imported[1]
assert.deepEqual(momentRows(),expected)
posts=[post]
comments[0].replyToAuthorType="character"
comments[0].replyToAuthorId="hidden"
assert.ok(!JSON.stringify(momentRows()).includes("原评"))
comments=comments.slice(1)
assert.ok(!JSON.stringify(momentRows()).includes("fact-wait"))
const config=require("../lib/memory-storage.ts")
const load=config.loadMemoryConfig
config.loadMemoryConfig=()=>({...load(),shortTermAllowedSources:{moments:false}})
const hidden=send("off",14,true,true)
assert.ok(!hidden.text.includes("朋友圈")&&!hidden.base.wbActivationContext.includes("fact-"))
config.loadMemoryConfig=load
post.likes=[]
posts=[]
assert.equal(momentRows().length,0)
assert.deepEqual(send("empty",5,true,true).body,send("empty-original",5,true,false).body)
posts=[{...post,authorType:"user",authorId:"user",visibility:["c"]}]
assert.deepEqual(momentRows(),momentRows({privateMomentBatches:undefined}))
posts=[{...post,authorId:"other",visibility:["c"]}]
assert.equal(momentRows().length,0)
console.log("PASS timeout 4:59/5:00/5:01, likes, old quotes, visibility, source off, summary and restoration")


posts=[post]
comments=[]
budget=120
const thin=send("thin",5,true,true)
comments=[phase("tail",20)]
const larger=send("thin",22,true,true,[3,6])
assert.ok(larger.d.alternative)
assert.equal(larger.prefix,thin.prefix)
assert.equal(larger.text.split("fact-tail").length,2)
const cropped=send("crop",22,true,true,[3,6])
assert.ok(!cropped.text.includes(post.photoDescription)&&cropped.text.includes("fact-tail")&&cropped.text.includes("咖啡店"))
comments.push({...phase("full",24),content:"长".repeat(9600)})
const limited=send("thin",26,true,true,[3,6,25])
assert.equal(limited.state,"limit")
console.log("PASS alternative",larger.d.size,larger.d.diagnostic.coverage.remaining,"cropped",cropped.d.size,"limit",limited.d.size)
budget=9000
posts=[{...post,id:"p2",content:"另一个话题，放在另外一条动态。"},post]
comments=[phase("first",15),{...phase("second",15),postId:"p2"}]
const together=momentRows()
assert.equal(new Set(together.map(r=>r.id)).size,4)
assert.ok(together.find(r=>r.content.includes("fact-second")).content.includes("另一个话题"))
assert.ok(!together.find(r=>r.content.includes("fact-first")).content.includes("另一个话题"))
posts.reverse()
assert.deepEqual(momentRows(),together)
console.log("PASS same-second post identity and ordering")


for(const offline of [true,false]) for(const h of [9000,120]){
    budget=h
    const key="pre-start-"+h
    posts=[{...post,content:"x".repeat(36000)}]
    comments=[]
    const first=send(key,10,offline,true,[5,7])
    assert.ok(!first.text.includes(post.photoDescription))
    comments=[phase("late",2,"npc",{privateBatch:batch("late",3)})]
    const anchor=localStorage.getItem(first.d.key)
    for(const [time,save] of [[12,false],[12,true],[14,true]]){
        const r=send(key,time,offline,true,time===12?[5,7,11]:[5,7,11,13],save)
        assert.equal(r.text.split("fact-late").length,2,"late before start "+offline+" "+h+" "+time)
        assert.equal(r.prefix,first.prefix)
        assert.equal(r.state,"reused")
        if(h===9000)assert.equal(r.d.size,r.d.baseSize)
        if(!save){
            assert.equal(localStorage.getItem(first.d.key),anchor)
            const tool=buildProviderRequest(r.config,r.preset,[...r.messages,
                {role:"assistant",content:"",toolCalls:[{id:"ob",name:"search",args:{}}]},
                {role:"tool",toolCallId:"ob",name:"search",content:"done"}],{})
            assert.equal(JSON.stringify(tool.body.messages).split("fact-late").length,2)
            assert.equal(localStorage.getItem(first.d.key),anchor)
        }
    }
    comments.push(phase("oversized",4,"npc",{content:"z".repeat(90000)}))
    const limit=send(key,16,offline,true,[5,7,11,13,15])
    assert.equal(limit.state,"limit")
    assert.ok(!limit.text.includes("z".repeat(100)))
    comments=[phase("discard",1),phase("huge",2,"npc",{content:"y".repeat(36000)})]
    const cropped=send(key+"old",10,offline,true,[5,7])
    comments=[phase("discard",1),phase("tie",1)]
    const after=send(key+"old",12,offline,true,[5,7,11])
    assert.equal(after.prefix,cropped.prefix)
    assert.ok(!after.text.includes("fact-discard"))
    assert.equal(after.text.split("fact-tie").length,2,"tie "+offline+" "+h+" "+after.d.baseSize)
}
budget=9000
posts=[post]
console.log("PASS late before start, same time, small budget, cropped batch, preview and tools")

async function chatRoutes(){
    const settings=require("../lib/settings-storage.ts")
    const memory=require("../lib/memory-service.ts")
    const {buildChatPromptMessages,previewPromptPayload,previewPromptRequestSnapshot}=require("../lib/chat-engine.ts")
    const cfg={id:"mock",provider:"OpenRouter",defaultModel:"anthropic/claude-opus-5.5",apiKey:"mock",opusRoute:true}
    const preset={id:"test",opusOfflineEnd:"a",opusOnlineEnd:"a",prompts:["a","shortTermMemory"].map(identifier=>({
        identifier,name:identifier,enabled:true,role:"system",marker:identifier!=="a",content:identifier==="a"?"fixed":""
    }))}
    Object.assign(settings,{loadBindingConfig:()=>({}),resolveBinding:()=>({apiConfigId:"mock",presetId:"test"}),
        loadApiConfigs:()=>[cfg],loadPresets:()=>[preset],loadWorldBooks:()=>[],loadRegexes:()=>[],resolveUserIdentity:()=>({id:"u",name:"Reader"})})
    let query="",reads=0
    memory.retrieveMemoriesForPrompt=async(_,text)=>{query=text;return []}
    memory.retrieveCoreMemoriesForPrompt=async()=>[]
    const history=[{id:"prompt",role:"user",createdAt:iso(30*minute),content:"talk",sessionId:session.id}]
    posts=[post]
    now=start+30*minute
    comments=[phase("done",20),phase("pending",32)]
    storage.privateMomentSnapshot=async()=>{reads++;return {posts,comments:new Map([[post.id,comments]])}}
    for(const appTags of [["chat","text"],["chat","offline"]]){
        const options={appTags,ordinaryPrivate:true}
        const {llmMessages}=await buildChatPromptMessages(session,history,options)
        assert.ok(query.includes("fact-done")&&!query.includes("fact-pending"))
        const actual=JSON.stringify(llmMessages)
        assert.ok(actual.includes("fact-done")&&!actual.includes("fact-pending"))
        const preview=await previewPromptPayload(session,history,options)
        assert.ok(!JSON.stringify(preview.messages).includes("fact-pending"))
        const debug=JSON.stringify((await previewPromptRequestSnapshot(session,history,options)).messages)
        assert.ok(debug.includes("fact-done")&&!debug.includes("fact-pending"))
    }
    assert.equal(reads,6)
    const {BRIDGE_EVENT_SENTINEL,SCREEN_CHAT_SENTINEL}=require("../lib/push-bridge-shared.ts")
    for(const [id,content] of [["_bridge_sentinel_rule",BRIDGE_EVENT_SENTINEL],["_screen_chat_sentinel",SCREEN_CHAT_SENTINEL]]){
        const synthetic={...history[0],id,content,status:"sent"}
        const {llmMessages}=await buildChatPromptMessages(session,[...history,synthetic],{appTags:["chat","text"]})
        assert.ok(JSON.stringify(llmMessages).includes("fact-pending"))
    }
    for(const options of [{},{appTags:[]},{appTags:["chat"]},{appTags:["chat","text"]}]){
        const {llmMessages}=await buildChatPromptMessages(session,history,options)
        assert.ok(JSON.stringify(llmMessages).includes("fact-pending"),"non-private "+JSON.stringify(options))
    }
    for(const tag of ["followup","idle_wake","reading","voice","video","period_care"]){
        const {llmMessages}=await buildChatPromptMessages(session,history,{appTags:["chat",tag]})
        assert.ok(JSON.stringify(llmMessages).includes("fact-pending"),tag)
    }
    assert.equal(reads,6)
    require("../lib/memory-storage.ts").loadMemoryConfig=()=>({shortTermOfflineTokenBudget:9000,shortTermTokenBudget:9000,historyCache:true,historyObserve:true})
    for(const offline of [false,true]){
        const turns=[23,25].map((m,i)=>({id:"turn-"+i,createdAt:iso(m*minute),
            userContent:"question-"+i,assistantContent:"answer-"+i,summary:"summary-"+i}))
        const h=buildOfflinePromptHistory(session,turns,"current")
        if(!offline) for(const [i,m] of h.entries()){m.id="msg-"+i;m.content=m.content.replace(/<[^>]+>/g,"")}
        const run=async state=>{
            storage.privateMomentSnapshot=async()=>state==="ok"?{posts,comments:new Map([[post.id,comments]])}:
                {posts:[],comments:new Map(),unavailable:state==="failed"}
            const historyJob={}
            const {llmMessages,config}=await buildChatPromptMessages(session,h,{ordinaryPrivate:true,historyJob,
                appTags:["chat",offline?"offline":"text"]})
            const req=buildProviderRequest(config,preset,toLlmRequestMessages(llmMessages),{})
            const d=config.historyDraft?.()
            if(state==="failed"){
                assert.ok(!historyJob.saved && !d && !JSON.stringify(req.body).includes(post.content) && !query.includes("fact-done"))
                return "skipped"
            }
            historyJob.saved?.()
            return d.diagnostic.reason??d.diagnostic.state
        }
        const sequence=[]
        for(const state of ["failed","ok","failed","failed","ok","deleted","deleted","failed","ok"])sequence.push(await run(state))
        assert.deepEqual(sequence,["skipped","first","skipped","skipped","reused","validation","validation","skipped","validation_pause"])
    }
    console.log("PASS first and repeated read failures, recovery, confirmed deletion and pause")
    console.log("PASS private online/offline builder, previews, retrieval and non-private routing")
}
chatRoutes().catch(e=>{console.error(e);process.exitCode=1})
